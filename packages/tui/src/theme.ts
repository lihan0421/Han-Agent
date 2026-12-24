export type ThemeName = "dark" | "light" | "mono";

export interface Theme {
  readonly name: ThemeName;
  readonly enabled: boolean;
  dim(s: string): string;
  bold(s: string): string;
  italic(s: string): string;
  green(s: string): string;
  red(s: string): string;
  yellow(s: string): string;
  cyan(s: string): string;
  magenta(s: string): string;
  accent(s: string): string;
}

function wrap(code: string, enabled: boolean): (s: string) => string {
  return enabled ? (s: string) => `\x1b[${code}m${s}\x1b[0m` : (s: string) => s;
}

export function getTheme(name: ThemeName = "dark", forceColor?: boolean): Theme {
  const isTTY = forceColor ?? Boolean(process.stdout.isTTY);
  const enabled = name !== "mono" && isTTY;

  if (name === "light") {
    return {
      name,
      enabled,
      dim: wrap("90", enabled),
      bold: wrap("1", enabled),
      italic: wrap("3", enabled),
      green: wrap("32", enabled),
      red: wrap("31", enabled),
      yellow: wrap("33", enabled),
      cyan: wrap("34", enabled),
      magenta: wrap("35", enabled),
      accent: wrap("1;34", enabled),
    };
  }

  return {
    name,
    enabled,
    dim: wrap("2", enabled),
    bold: wrap("1", enabled),
    italic: wrap("3", enabled),
    green: wrap("32", enabled),
    red: wrap("31", enabled),
    yellow: wrap("33", enabled),
    cyan: wrap("36", enabled),
    magenta: wrap("35", enabled),
    accent: wrap("1;36", enabled),
  };
}
