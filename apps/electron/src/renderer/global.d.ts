import type { HarnessEvent, Snapshot } from "@saddlepoint/protocol";

declare global {
  interface Window {
    saddlepoint: {
      snapshot(): Promise<Snapshot>;
      rpc<T>(method: string, params?: unknown): Promise<T>;
      connection(): Promise<{ baseUrl: string; token: string; workspace: string }>;
      chooseWorkspace(): Promise<string | null>;
      chooseDirectory(defaultPath?: string): Promise<string | null>;
      chooseImages(): Promise<string[]>;
      revealSkills(): Promise<{ path: string }>;
      openExternal(url: string): Promise<unknown>;
      speak(text: string): Promise<unknown>;
      dictate(): Promise<string>;
      onEvent(callback: (event: HarnessEvent) => void): () => void;
    };
  }
}

export {};
