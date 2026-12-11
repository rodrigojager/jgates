/** What a provider call or a model listing is configured with (the host passes it; nothing here is read from a file). */
export interface SemanticGateConfig {
  provider?: string;
  model?: string;
  /** Deadline of a command the package runs itself (a CLI's model listing), in milliseconds. */
  timeoutMs: number;
  baseUrl?: string;
  apiKeyEnv?: string;
  /**
   * A named connection of the user's preferences (config.json > connections, type openai-compatible). When set, the
   * provider name is the connection's and the call goes to its baseUrl with its key name and its extra headers.
   */
  connection?: string;
  /** Extra HTTP headers of a connection; never a credential (refused by name), the key goes in the key store. */
  headers?: Record<string, string>;
  /** Explicit confirmation that a plain http baseUrl that is not loopback may carry the key in clear text. */
  allowInsecureHttp?: boolean;
  /** false: the key comes only from the environment, never from the user's key store (a CI run). */
  secretStore?: boolean;
  reasoningEffort?: string;
  /** The command and arguments that list the models of a CLI provider, instead of the CLI's own. */
  modelListCommand?: string;
  modelListArgs?: string[];
}

export interface ProviderModel {
  id: string;
  name?: string;
  reasoningEfforts?: string[];
  raw?: unknown;
}
