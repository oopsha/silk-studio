import type { MetadataGroup, MetadataObject } from "@silk-studio/db-protocol";
import type {
  CatalogTreeNode,
  SchemaTreeNode,
} from "./connectionTreeService";

export function matchesTreeFilter(name: string, filter: string): boolean {
  const needle = filter.trim();
  if (!needle) return true;

  // Preserve the familiar substring search for ordinary input. When `*` is present, it
  // represents any number of characters: `order*item` matches `ORDER_LINE_ITEM`, and the
  // same matcher is used for both object names and descriptions below.
  if (!needle.includes("*")) {
    return name.toLowerCase().includes(needle.toLowerCase());
  }

  const wildcardPattern = needle
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(wildcardPattern, "i").test(name);
}

export type FilteredSchemaView = {
  schema: SchemaTreeNode;
  /** True when the schema row itself should stay visible under the current filter. */
  visible: boolean;
  /** True when the schema name matched (show all loaded objects). */
  schemaNameMatched: boolean;
  groups: Array<{
    group: MetadataGroup;
    objects: MetadataObject[];
  }>;
  /** Oracle "Invalid objects" node contents (filtered like a group); `null` when not reported. */
  invalidObjects: MetadataObject[] | null;
};

export type FilteredCatalogView = {
  catalog: CatalogTreeNode;
  visible: boolean;
  catalogNameMatched: boolean;
  schemas: FilteredSchemaView[];
};

/**
 * Client-side filter over currently loaded tree data.
 * Unloaded schemas only appear when their name matches.
 */
export function filterSchemaTree(
  schemas: SchemaTreeNode[],
  filter: string,
): FilteredSchemaView[] {
  const needle = filter.trim();
  if (!needle) {
    return schemas.map((schema) => ({
      schema,
      visible: true,
      schemaNameMatched: false,
      groups: schema.groups.map((group) => ({
        group,
        objects: group.objects,
      })),
      invalidObjects: schema.invalidObjects ?? null,
    }));
  }

  return schemas.map((schema) => {
    const schemaNameMatched = matchesTreeFilter(schema.name, needle);

    if (schema.status !== "loaded") {
      return {
        schema,
        visible: schemaNameMatched,
        schemaNameMatched,
        groups: [],
        invalidObjects: null,
      };
    }

    if (schemaNameMatched) {
      return {
        schema,
        visible: true,
        schemaNameMatched: true,
        groups: schema.groups.map((group) => ({
          group,
          objects: group.objects,
        })),
        invalidObjects: schema.invalidObjects ?? null,
      };
    }

    const matches = (object: MetadataObject) =>
      matchesTreeFilter(object.name, needle) ||
      matchesTreeFilter(object.comment ?? "", needle);
    const groups = schema.groups
      .map((group) => ({
        group,
        objects: group.objects.filter(matches),
      }))
      .filter((entry) => entry.objects.length > 0);
    const invalidObjects = schema.invalidObjects?.filter(matches) ?? [];

    return {
      schema,
      visible: groups.length > 0 || invalidObjects.length > 0,
      schemaNameMatched: false,
      groups,
      // Under a filter the node only shows when something in it matches, like a group.
      invalidObjects: invalidObjects.length > 0 ? invalidObjects : null,
    };
  });
}

export function filterCatalogTree(
  catalogs: CatalogTreeNode[],
  filter: string,
): FilteredCatalogView[] {
  const needle = filter.trim();
  return catalogs.map((catalog) => {
    const catalogNameMatched = matchesTreeFilter(catalog.name, needle);
    const schemas = filterSchemaTree(catalog.schemas, filter);
    const anySchemaVisible = schemas.some((entry) => entry.visible);

    if (!needle) {
      return {
        catalog,
        visible: true,
        catalogNameMatched: false,
        schemas,
      };
    }

    if (catalogNameMatched) {
      return {
        catalog,
        visible: true,
        catalogNameMatched: true,
        schemas: filterSchemaTree(catalog.schemas, ""),
      };
    }

    return {
      catalog,
      visible: anySchemaVisible,
      catalogNameMatched: false,
      schemas,
    };
  });
}
