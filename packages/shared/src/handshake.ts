export interface HelloMessage {
  type: "kanbanos-hello";
  version: string;
  platform: string;
  arch: string;
  pid: number;
}

export interface HelloAckMessage {
  type: "kanbanos-hello-ack";
  version: string;
  clientId: string;
}
