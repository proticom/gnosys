declare module "@huggingface/transformers" {
  export const env: { cacheDir: string };

  export function pipeline(task: "feature-extraction", model: string, options: { dtype: "fp32" }): Promise<{
    (texts: string[], options: { pooling: "cls" | "mean"; normalize: boolean }): Promise<{ tolist(): unknown }>;
    tokenizer: {
      (texts: string[], options: Record<string, unknown>): unknown;
      encode(text: string, options: { add_special_tokens: false }): number[];
      decode(tokens: number[], options: { skip_special_tokens: true }): string;
    };
  }>;

  export function pipeline(task: "automatic-speech-recognition", model: string): Promise<
    (input: string, options: Record<string, unknown>) => Promise<{
      text: string;
      chunks?: Array<{ text: string; timestamp: [number, number | null] }>;
    }>
  >;
}
