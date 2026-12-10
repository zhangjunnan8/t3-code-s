import { requireOptionalNativeModule } from "expo";

type Configuration = {
  versionCode: number;
  versionName: string;
  sdk: number;
  abis: string[];
  source: string;
};
type UpdatesModule = {
  addListener(
    event: "downloadProgress",
    listener: (event: { percent: number }) => void,
  ): { remove(): void };
  configuration(): Configuration;
  setSource(source: string): Promise<void>;
  readManifest(source: string): Promise<string>;
  download(url: string, size: number, sha256: string, versionCode: number): Promise<void>;
  verifyReady(): Promise<void>;
  install(): Promise<"permission" | "installer">;
};
export const androidUpdates = requireOptionalNativeModule<UpdatesModule>("T3CodeSUpdates");
