export interface AzureLiveCredentials {
  endpoint: string;
  key: string;
}

export interface DiscoverAzureLiveOptions {
  env?: Record<string, string | undefined>;
  hermesEnv?: Record<string, string | undefined>;
  home?: string;
  runtimePath?: string;
  probePath?: string;
  hermesConfigPath?: string;
}

export function hermesKeyNames(endpoint: string, yamlText: string): string[];
export function normalizeAzureEndpoint(raw: unknown): string | null;
export function discoverAzureLive(options?: DiscoverAzureLiveOptions): AzureLiveCredentials | null;
