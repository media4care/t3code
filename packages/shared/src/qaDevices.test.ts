import { describe, expect, it } from "vite-plus/test";
import {
  LOCAL_DEVICE_HOST_ID,
  ProjectId,
  type DevicePoolEntry,
  type QaSuite,
} from "@t3tools/contracts";

import {
  androidReleaseForApiLevel,
  qaDeviceAssignments,
  qaDeviceRequirementLabel,
  qaDeviceUnavailableReason,
  qaSimlockOsLabel,
  qaSimlockRequirementDevices,
} from "./qaDevices.ts";

const device = (value: Pick<DevicePoolEntry, "key" | "name"> & Partial<DevicePoolEntry>) => ({
  hostId: LOCAL_DEVICE_HOST_ID,
  deviceId: value.key,
  platform: "android" as const,
  version: "Android",
  physical: false,
  formFactor: "tablet" as const,
  state: "stopped" as const,
  inUse: false,
  lastSeenAt: null,
  ...value,
});

const stoppedAvd = device({ key: "avd", name: "Pixel_Tablet" });
const runningAvd = device({ key: "running", name: "Tablet_7", state: "running" });
const samsung = device({
  key: "samsung",
  name: "samsung SM-T515",
  physical: true,
  state: "connected",
});
const suite = (devices: QaSuite["devices"]): QaSuite => ({
  id: "flows",
  name: "Flows",
  command: "maestro test flows",
  ...(devices ? { devices } : {}),
});
const names = (assignments: ReturnType<typeof qaDeviceAssignments>) =>
  assignments.map((assignment) => assignment.device?.name ?? null);

describe("qaDeviceAssignments", () => {
  it("prefers emulators, then running ones, and skips devices a local command cannot reach", () => {
    const remote = device({ key: "remote", name: "Remote", hostId: "mac-mini", state: "running" });
    const phone = device({
      key: "phone",
      name: "Medium_Phone",
      formFactor: "phone",
      state: "running",
    });
    const [tablet] = qaDeviceAssignments(suite([{ platform: "android", formFactor: "tablet" }]), [
      samsung,
      stoppedAvd,
      remote,
      phone,
      runningAvd,
    ]);
    expect(tablet?.device?.name).toBe("Tablet_7");
    expect(tablet?.candidates.map(({ name }) => name)).toEqual([
      "Tablet_7",
      "Pixel_Tablet",
      "samsung SM-T515",
    ]);
  });

  it("uses a chosen device while it is available and otherwise the default device", () => {
    const flows = suite([{ id: "tablet", platform: "android", defaultDevice: "Pixel_Tablet" }]);
    const chosen = [{ suiteId: "flows", requirement: "tablet", deviceKey: "samsung" }];
    expect(names(qaDeviceAssignments(flows, [runningAvd, stoppedAvd, samsung]))).toEqual([
      "Pixel_Tablet",
    ]);
    const [assignment] = qaDeviceAssignments(flows, [runningAvd, stoppedAvd, samsung], chosen);
    expect(assignment).toMatchObject({ chosenKey: "samsung", device: samsung });
    expect(assignment?.automatic?.name).toBe("Pixel_Tablet");
    const offline = { ...samsung, state: "offline" as const };
    expect(names(qaDeviceAssignments(flows, [runningAvd, stoppedAvd, offline], chosen))).toEqual([
      "Pixel_Tablet",
    ]);
  });

  it("takes only devices on a required OS version, and says which versions are missing", () => {
    const android13 = device({ key: "a13", name: "Tablet_API_33", version: "Android 13" });
    const android15 = device({ key: "a15", name: "Tablet_API_35", version: "Android 15" });
    const [tablet] = qaDeviceAssignments(suite([{ platform: "android", os: ["15"] }]), [
      runningAvd,
      android13,
      android15,
    ]);
    expect(tablet?.candidates.map(({ name }) => name)).toEqual(["Tablet_API_35"]);
    const [missing] = qaDeviceAssignments(suite([{ platform: "android", os: ["12", "14"] }]), [
      runningAvd,
      android13,
    ]);
    expect(qaDeviceUnavailableReason(missing!)).toMatch(
      /^No Android device on Android 12 or Android 14 is available\./,
    );
  });

  it("gives each requirement its own device and blocks the one left without", () => {
    const pair = suite([
      { id: "host", platform: "android" },
      { id: "guest", platform: "android" },
      { id: "watcher", platform: "android", type: "physical" },
    ]);
    expect(names(qaDeviceAssignments(pair, [runningAvd, samsung]))).toEqual([
      "Tablet_7",
      "samsung SM-T515",
      null,
    ]);
  });
  it("skips devices another suite's run holds, and waits for a chosen one or the only fit", () => {
    const b2c = { projectId: ProjectId.make("senior"), suiteId: "b2c", suiteName: "Senior B2C" };
    const held = { ...runningAvd, qaRun: b2c };
    const tablets = suite([{ id: "tablet", platform: "android", formFactor: "tablet" }]);
    const [other] = qaDeviceAssignments(tablets, [held, stoppedAvd], [], "family");
    expect(other).toMatchObject({ device: stoppedAvd, busy: null });

    const chosen = [{ suiteId: "flows", requirement: "tablet", deviceKey: held.key }];
    const [waiting] = qaDeviceAssignments(tablets, [held, stoppedAvd], chosen, "family");
    expect(waiting).toMatchObject({ device: null, busy: held, automatic: stoppedAvd });
    const [onlyFit] = qaDeviceAssignments(tablets, [held], [], "family");
    expect(onlyFit).toMatchObject({ device: null, busy: held });

    // While its own run holds the device, the suite still shows it as its device.
    const own = {
      ...runningAvd,
      qaRun: { ...b2c, projectId: ProjectId.make("family"), suiteId: "flows" },
    };
    expect(qaDeviceAssignments(tablets, [own], [], "family")[0]).toMatchObject({
      device: own,
      busy: null,
    });
  });
});

describe("qaDeviceUnavailableReason", () => {
  it("names the missing device, the known ones that are offline, and how to add one", () => {
    const [missing] = qaDeviceAssignments(
      suite([{ platform: "android", formFactor: "tablet", type: "physical" }]),
      [{ ...samsung, state: "offline" }, stoppedAvd],
    );
    expect(qaDeviceUnavailableReason(missing!)).toBe(
      "No physical Android tablet is available. samsung SM-T515 is offline. Connect one with USB debugging on.",
    );
    expect(qaDeviceRequirementLabel({ platform: "ios", type: "virtual" })).toBe("iOS simulator");
    expect(qaDeviceRequirementLabel({ platform: "ios", formFactor: "tablet" })).toBe("iOS tablet");
  });
});

describe("androidReleaseForApiLevel", () => {
  it("names the release Simlock's API levels stand for, and none for an unknown level", () => {
    expect(["28", "30", "32", "35"].map(androidReleaseForApiLevel)).toEqual([
      "9",
      "11",
      "12L",
      "15",
    ]);
    expect(androidReleaseForApiLevel("99")).toBeNull();
  });
});

describe("qaSimlockRequirementDevices", () => {
  const simlock = (id: string, name: string, version: string, physical = true) => ({
    id,
    name,
    platform: "android" as const,
    version,
    physical,
    enrolled: true,
    simlockState: null,
    state: "ready",
    detail: "",
  });
  const lab = [
    simlock("R52N51B9Y0L", "SM-T515", "30"),
    simlock("R52N509YMQY", "SM-T515", "28"),
    simlock("R9TR204800J", "SM-T505", "31"),
    simlock("emulator-5554", "SM-T515", "35", false),
  ];

  it("finds every physical device of the model a lane names", () => {
    const found = qaSimlockRequirementDevices(
      { platform: "android", type: "physical", defaultDevice: "SM-T515" },
      lab,
    );
    expect(found.map((entry) => [entry.id, qaSimlockOsLabel(entry)])).toEqual([
      ["R52N51B9Y0L", "Android 11 · API 30"],
      ["R52N509YMQY", "Android 9 · API 28"],
    ]);
  });

  it("finds only the unit a lane names by its id", () => {
    const found = qaSimlockRequirementDevices(
      { platform: "android", type: "physical", defaultDevice: "R52N509YMQY" },
      lab,
    );
    expect(found.map((entry) => entry.id)).toEqual(["R52N509YMQY"]);
  });

  it("leaves virtual lanes and lanes without a model alone", () => {
    expect(
      qaSimlockRequirementDevices({ platform: "android", defaultDevice: "SM-T515" }, lab),
    ).toEqual([]);
    expect(qaSimlockRequirementDevices({ platform: "android", type: "physical" }, lab)).toEqual([]);
  });
});
