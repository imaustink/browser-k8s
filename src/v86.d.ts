// Minimal typings for the v86 emulator's global `V86` constructor.
// See https://github.com/copy/v86 for the full API surface.

export interface V86ImageRef {
  url?: string;
  buffer?: ArrayBuffer;
  async?: boolean;
  size?: number;
}

export interface V86FilesystemRef {
  baseurl?: string;
  basefs?: string;
}

export interface V86Options {
  wasm_path: string;
  bios?: V86ImageRef;
  vga_bios?: V86ImageRef;
  memory_size?: number;
  vga_memory_size?: number;
  autostart?: boolean;
  disable_speaker?: boolean;
  disable_keyboard?: boolean;
  disable_mouse?: boolean;
  cdrom?: V86ImageRef;
  hda?: V86ImageRef;
  hdb?: V86ImageRef;
  bzimage?: V86ImageRef;
  initrd?: V86ImageRef;
  filesystem?: V86FilesystemRef;
  bzimage_initrd_from_filesystem?: boolean;
  cmdline?: string;
  initial_state?: V86ImageRef;
  network_relay_url?: string;
}

export interface V86Instance {
  add_listener(event: string, listener: (data: unknown) => void): void;
  remove_listener(event: string, listener: (data: unknown) => void): void;
  serial0_send(data: string): void;
  run(): Promise<void> | void;
  stop(): Promise<void> | void;
  restart(): void;
  destroy?(): Promise<void> | void;
  save_state(): Promise<ArrayBuffer>;
  restore_state(state: ArrayBuffer): Promise<void> | void;
  keyboard_send_text(text: string): void;
  bus: { send(name: string, value?: unknown): void };
}

export interface V86Constructor {
  new (options: V86Options): V86Instance;
}

declare global {
  interface Window {
    V86?: V86Constructor;
  }
}

export {};
