export type ObjectMode = "loose" | "strict";

export interface ZodClientGeneratorConfig {
  input?: string;
  output?: string;
  paths?: string[];
  ignoreHeaders?: string[];
  strict?: boolean;
  objects?: ObjectMode;
  har?: { hosts?: string[] };
}

export interface ResolvedConfig {
  input: string;
  output: string;
  paths?: string[];
  ignoreHeaders: string[];
  strict?: boolean;
  objects?: ObjectMode;
  har?: { hosts?: string[] };
}

export interface CliConfigOverrides {
  input?: string;
  output?: string;
  paths?: string[];
  ignoreHeaders?: string[];
  strict?: boolean;
  objects?: ObjectMode;
  config?: string;
}

export const defineConfig = (config: ZodClientGeneratorConfig): ZodClientGeneratorConfig => config;
