// Request-time configuration resolved from a saved provider connection, never process environment.
export type ModelEndpointConfig = {
  model: string;
  openai: { apiKey: string; baseUrl: string; api: 'responses' | 'chat-completions'; maxTokens?: number };
};
