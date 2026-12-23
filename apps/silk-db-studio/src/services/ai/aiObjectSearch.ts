import type { FoundMetadataObject, MetadataObjectKind } from "@silk-studio/db-protocol";
import { bridgeFindObjectsByName } from "../connection/connectionBridge";
import { ConnectionTreeService } from "../connection/connectionTreeService";
import type { ConnectionProfile } from "../connection/connectionTypes";

/** Kept small on purpose: every result is sent again with each later step of the answer. */
const MAX_RESULTS = 30;
/** Objects where only a column's comment matched are weak hits; don't let them fill the list. */
const MAX_COLUMN_COMMENT_RESULTS = 10;
const MAX_COMMENT_CHARS = 80;
/** The agent stops at this many rows per search (`DbDialect.FIND_OBJECTS_MAX_ROWS`). */
const AGENT_ROW_CAP = 200;

type MatchedOn = "name" | "comment" | "columnComment";

type Hit = {
  connectionName: string;
  object: FoundMetadataObject;
  matchedOn: MatchedOn;
  matchedTerms: number;
};

const MATCH_ORDER: readonly MatchedOn[] = ["name", "comment", "columnComment"];

/**
 * Objects the Explorer already loaded. The database search returns an arbitrary part of the
 * matches once it hits its row cap, so a table whose own comment matches could be missing.
 */
function searchLoadedObjects(
  profileId: string,
  terms: readonly string[],
  kinds: readonly MetadataObjectKind[] | undefined,
): FoundMetadataObject[] {
  const cache = ConnectionTreeService.getCache(profileId);
  const scopes =
    cache.catalogs.length > 0
      ? cache.catalogs.map((catalog) => ({
          catalogName: catalog.name as string | undefined,
          schemas: catalog.schemas,
        }))
      : [{ catalogName: undefined, schemas: cache.schemas }];
  const found: FoundMetadataObject[] = [];
  for (const { catalogName, schemas } of scopes) {
    for (const schema of schemas) {
      for (const { name, kind, comment } of schema.groups.flatMap((group) => group.objects)) {
        if (kinds && !kinds.includes(kind)) continue;
        const text = `${name}\n${comment ?? ""}`.toLowerCase();
        if (!terms.some((term) => text.includes(term))) continue;
        found.push({ catalogName, schemaName: schema.name, name, kind, commentSnippet: comment });
      }
    }
  }
  return found;
}

function toHit(
  connectionName: string,
  object: FoundMetadataObject,
  terms: readonly string[],
): Hit {
  const name = object.name.toLowerCase();
  const comment = (object.commentSnippet ?? "").toLowerCase();
  return {
    connectionName,
    object,
    matchedOn: terms.some((term) => name.includes(term))
      ? "name"
      : terms.some((term) => comment.includes(term))
        ? "comment"
        : "columnComment",
    matchedTerms: terms.filter((term) => name.includes(term) || comment.includes(term)).length,
  };
}

/** More of the user's words first, then the stronger kind of match, then the closest text. */
function compareHits(a: Hit, b: Hit): number {
  const length = ({ object, matchedOn }: Hit) =>
    matchedOn === "comment" ? (object.commentSnippet ?? "").length : object.name.length;
  return (
    b.matchedTerms - a.matchedTerms ||
    MATCH_ORDER.indexOf(a.matchedOn) - MATCH_ORDER.indexOf(b.matchedOn) ||
    length(a) - length(b) ||
    a.object.name.localeCompare(b.object.name)
  );
}

/** Finds objects by any of `searchTerms` in every given profile, best matches first. */
export async function searchObjectsForAi(
  profiles: readonly ConnectionProfile[],
  searchTerms: readonly string[],
  kinds: MetadataObjectKind[] | undefined,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const terms = searchTerms.map((term) => term.toLowerCase());
  const incompleteConnections = new Set<string>();
  const perProfile = await Promise.all(
    profiles.map(async (profile) => {
      const objects = new Map<string, FoundMetadataObject>();
      const add = (object: FoundMetadataObject) => {
        const key = JSON.stringify([
          object.catalogName ?? "",
          object.schemaName,
          object.kind,
          object.name,
        ]);
        if (!objects.has(key)) objects.set(key, object);
      };
      for (const term of searchTerms) {
        if (signal?.aborted) throw new Error("Cancelled.");
        try {
          const result = await bridgeFindObjectsByName(profile.id, term, {
            contains: true,
            kinds,
            includeSystemObjects: profile.showSystemObjects,
          });
          if (result.partial || result.objects.length >= AGENT_ROW_CAP) {
            incompleteConnections.add(profile.name);
          }
          result.objects.forEach(add);
        } catch {
          incompleteConnections.add(profile.name);
        }
      }
      searchLoadedObjects(profile.id, terms, kinds).forEach(add);
      return [...objects.values()].map((object) => toHit(profile.name, object, terms));
    }),
  );

  const hits = perProfile.flat().sort(compareHits);
  let columnCommentHits = 0;
  const shown = hits
    .filter(
      ({ matchedOn }) =>
        matchedOn !== "columnComment" || ++columnCommentHits <= MAX_COLUMN_COMMENT_RESULTS,
    )
    .slice(0, MAX_RESULTS);

  // Grouped by connection, so its name isn't repeated for every object.
  const connections: Record<string, unknown[]> = {};
  for (const { connectionName, object, matchedOn } of shown) {
    const comment = object.commentSnippet?.trim();
    (connections[connectionName] ??= []).push({
      catalogName: object.catalogName,
      schema: object.schemaName,
      name: object.name,
      kind: object.kind,
      comment:
        comment && comment.length > MAX_COMMENT_CHARS
          ? `${comment.slice(0, MAX_COMMENT_CHARS - 1)}…`
          : comment || undefined,
      matchedOn,
    });
  }
  return {
    terms: searchTerms,
    connections,
    omitted: hits.length - shown.length,
    ...(incompleteConnections.size > 0
      ? {
          incompleteConnections: [...incompleteConnections],
          note: "The search failed, timed out or hit its row limit on incompleteConnections, so objects may be missing there. Do not say an object does not exist; search again with a more specific term or fewer kinds.",
        }
      : {}),
  };
}
