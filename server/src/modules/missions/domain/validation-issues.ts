import type { ZodError } from "zod";
import type { MissionValidationIssue } from "@paperclipai/shared";

export function zodIssues(code: string, error: ZodError, prefix = ""): MissionValidationIssue[] {
  return error.issues.slice(0, 100).map((issue) => ({
    code,
    path: [prefix, ...issue.path.map(String)].filter(Boolean).join("."),
    message: issue.message,
  }));
}

export function duplicateKeyIssues(code: string, path: string, keys: readonly string[]): MissionValidationIssue[] {
  const seen = new Set<string>();
  const issues: MissionValidationIssue[] = [];
  keys.forEach((key, index) => {
    if (seen.has(key)) issues.push({ code, path: `${path}[${index}]`, message: `Duplicate key "${key}"` });
    seen.add(key);
  });
  return issues;
}
