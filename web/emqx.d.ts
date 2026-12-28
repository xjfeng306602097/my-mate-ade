export function emqxSocket(config: {
  url: string;
  username: string;
  password: string;
  room: string;
  slot: string;
}): {
  binaryType: "arraybuffer";
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number): void;
  onopen?: () => void;
  onmessage?: (event: { data: string | ArrayBuffer }) => void;
  onerror?: (event: { type: "error" }) => void;
  onclose?: (event: { code: number }) => void;
};
