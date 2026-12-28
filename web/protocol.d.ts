type Pair = { key: string; privateKey: CryptoKey };
export function encode64(buffer: ArrayBuffer | Uint8Array): string;
export function decode64(text: string): Uint8Array;
export function ephemeral(): Promise<Pair>;
export function channel(
  role: "app" | "host",
  local: Pair,
  peer: string,
  id: string,
  secret: string
): Promise<{
  seal(value: unknown): Promise<ArrayBuffer>;
  open(data: ArrayBuffer): Promise<unknown>;
}>;
