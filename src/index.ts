export interface UtilityOptions {
  strict?: boolean;
}

export function runUtility(input: string, options: UtilityOptions = {}): string {
  const trimmed = input.trim();
  if (options.strict && trimmed.length === 0) {
    throw new Error("Input must not be empty in strict mode.");
  }
  return trimmed;
}
