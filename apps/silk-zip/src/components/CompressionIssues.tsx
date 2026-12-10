import type { CreateIssue } from "../archive";
import { tr } from "../i18n";

/** A very large build can touch thousands of files; the dialog lists the first of them. */
const LISTED = 200;

function IssueList({ title, issues, reason }: { title: string; issues: CreateIssue[]; reason: boolean }) {
  if (issues.length === 0) return null;
  // The engine reports them in the order it took the files; by name is easier to look through.
  const sorted = [...issues].sort((left, right) => left.path.localeCompare(right.path, undefined, { numeric: true }));
  return (
    <>
      <strong>{tr(title, issues.length.toLocaleString())}</strong>
      <ul>
        {sorted.slice(0, LISTED).map((issue) => (
          <li key={issue.path}>{issue.path}{reason ? ` (${tr(issue.kind === "inUse" ? "사용 중" : "삭제됨")})` : ""}</li>
        ))}
        {issues.length > LISTED ? <li>{tr("외 {0}개", (issues.length - LISTED).toLocaleString())}</li> : null}
      </ul>
    </>
  );
}

/** What the finished archive does not hold as it was when the compression started. */
export function CompressionIssues({ issues }: { issues: CreateIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <div className="zip-complete-issues">
      <IssueList title="제외된 파일 {0}개" issues={issues.filter((issue) => issue.kind !== "changed")} reason />
      <IssueList title="압축 중 변경된 파일 {0}개" issues={issues.filter((issue) => issue.kind === "changed")} reason={false} />
    </div>
  );
}
