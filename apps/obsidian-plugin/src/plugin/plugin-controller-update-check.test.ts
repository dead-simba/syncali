import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  Plugin,
  resetObsidianMocks,
  setRequestUrlMock,
} from "../test-stubs/obsidian";
import { DEFAULT_SYNC_FILE_RULES } from "../sync/core/file-rules";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../sync/core/vault-config-rules";
import { SYNCH_SETTINGS_KEY, type SynchPluginSettings } from "../settings/schema";
import { SynchPluginController } from "./plugin-controller";

const TestPlugin = Plugin as unknown as new () => Plugin;

function createPluginWithSettings(settings: SynchPluginSettings): Plugin & {
  savedData: Record<string, unknown> | null;
} {
  const plugin = new TestPlugin() as Plugin & {
    savedData: Record<string, unknown> | null;
  };
  plugin.savedData = null;
  plugin.loadData = async () => ({
    [SYNCH_SETTINGS_KEY]: settings,
  });
  plugin.saveData = async (value: unknown) => {
    plugin.savedData = value as Record<string, unknown>;
  };
  return plugin;
}

describe("SynchPluginController community plugin update check", () => {
  beforeEach(() => {
    resetObsidianMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("deduplicates in-flight update checks", async () => {
    let resolveRequest: ((value: unknown) => void) | null = null;
    const request = vi.fn(
      async () =>
        await new Promise((resolve) => {
          resolveRequest = resolve;
        }),
    );
    setRequestUrlMock(request);

    const controller = new SynchPluginController({
      plugin: new TestPlugin(),
      refreshUi: vi.fn(),
    });

    const firstCheck = controller.ensureCommunityPluginUpdateCheck();
    const secondCheck = controller.ensureCommunityPluginUpdateCheck();

    expect(controller.getCommunityPluginUpdateStatus()).toEqual({
      state: "checking",
      currentVersion: "0.0.1",
    });
    expect(request).toHaveBeenCalledTimes(1);

    resolveRequest?.({
      status: 200,
      json: { version: "0.0.2" },
    });
    await Promise.all([firstCheck, secondCheck]);

    expect(request).toHaveBeenCalledTimes(1);
    expect(controller.getCommunityPluginUpdateStatus()).toEqual({
      state: "update_available",
      currentVersion: "0.0.1",
      latestVersion: "0.0.2",
    });
  });

  it("stores failed update checks for settings rendering", async () => {
    setRequestUrlMock(
      vi.fn(async () => ({
        status: 200,
        json: {},
      })),
    );
    const controller = new SynchPluginController({
      plugin: new TestPlugin(),
      refreshUi: vi.fn(),
    });

    await controller.ensureCommunityPluginUpdateCheck();

    expect(controller.getCommunityPluginUpdateStatus()).toEqual({
      state: "failed",
      currentVersion: "0.0.1",
      error: "GitHub manifest does not contain a version.",
    });
  });

  it("refreshes plugin update checks after five minutes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const request = vi.fn(async () => ({
      status: 200,
      json: { version: "0.0.1" },
    }));
    setRequestUrlMock(request);
    const controller = new SynchPluginController({
      plugin: new TestPlugin(),
      refreshUi: vi.fn(),
    });

    await controller.ensureCommunityPluginUpdateCheck();
    await controller.ensureCommunityPluginUpdateCheck();

    expect(request).toHaveBeenCalledTimes(1);

    vi.setSystemTime(5 * 60 * 1000);
    await controller.ensureCommunityPluginUpdateCheck();

    expect(request).toHaveBeenCalledTimes(2);
  });

  it("checks the new server when the server address changes, instead of keeping the old verdict", async () => {
    // A fresh install starts on the upstream service, which requires 0.5.5;
    // the user's own server accepts this version.
    const request = vi.fn(async (input: unknown) => {
      const url = String((input as { url?: string }).url ?? "");
      if (url.startsWith("https://custom.synch.test/v1/obsidian-plugin/version-check")) {
        return { status: 200, json: { status: "ok", minVersion: "0.0.9", apiMajor: 1 } };
      }
      if (url.includes("/v1/obsidian-plugin/version-check")) {
        return {
          status: 200,
          json: {
            status: "update_required",
            minVersion: "0.5.5",
            apiMajor: 1,
            message: "Synch plugin update is required.",
          },
        };
      }
      return { status: 404, json: null };
    });
    setRequestUrlMock(request);
    const controller = new SynchPluginController({
      plugin: new TestPlugin(),
      refreshUi: vi.fn(),
    });
    await controller.initialize();
    expect(controller.getServerCompatibilityStatus().state).toBe("update_required");

    await controller.updateApiBaseUrl("https://custom.synch.test");

    expect(controller.getServerCompatibilityStatus().state).toBe("ok");
  });

  it("skips community update checks for self-hosted servers", async () => {
    const request = vi.fn(async (input: unknown) => {
      const url = String((input as { url?: string }).url ?? "");
      if (url.includes("/v1/obsidian-plugin/version-check")) {
        return {
          status: 200,
          json: {
            status: "ok",
            minVersion: "0.0.9",
            apiMajor: 1,
          },
        };
      }

      throw new Error(`unexpected request ${url}`);
    });
    setRequestUrlMock(request);
    const controller = new SynchPluginController({
      plugin: createPluginWithSettings({
        apiBaseUrl: "https://custom.synch.test",
        fileRules: DEFAULT_SYNC_FILE_RULES,
        vaultConfigSync: DEFAULT_VAULT_CONFIG_SYNC_RULES,
        syncEnabled: true,
      }),
      refreshUi: vi.fn(),
    });
    await controller.initialize();
    expect(request).toHaveBeenCalledTimes(1);

    await controller.ensureCommunityPluginUpdateCheck();

    expect(request).toHaveBeenCalledTimes(1);
    expect(controller.getCommunityPluginUpdateStatus()).toEqual({
      state: "idle",
      currentVersion: "0.0.1",
    });
  });
});
