export type AudioOutputChoice = {
  deviceId: string;
  label: string;
};

type OutputMediaDevices = MediaDevices & {
  selectAudioOutput?: () => Promise<MediaDeviceInfo>;
};

function outputDevices(): OutputMediaDevices {
  return navigator.mediaDevices as OutputMediaDevices;
}

export async function listAudioOutputs(): Promise<AudioOutputChoice[]> {
  const list = await navigator.mediaDevices.enumerateDevices();
  const seen = new Set<string>();
  const out: AudioOutputChoice[] = [];
  let unnamed = 0;
  for (const device of list) {
    if (device.kind !== "audiooutput") continue;
    if (!device.deviceId || device.deviceId === "default" || device.deviceId === "communications") continue;
    if (seen.has(device.deviceId)) continue;
    seen.add(device.deviceId);
    unnamed += 1;
    out.push({
      deviceId: device.deviceId,
      label: device.label.trim() || `输出设备 ${unnamed}`
    });
  }
  return out;
}

/** Chrome picker so the user can choose a device other than the browser default. */
export async function pickAudioOutput(): Promise<AudioOutputChoice | undefined> {
  const select = outputDevices().selectAudioOutput;
  if (!select) {
    throw new Error("当前浏览器不能单独选择输出设备。");
  }
  const picked = await select.call(navigator.mediaDevices);
  if (!picked?.deviceId) return undefined;
  return { deviceId: picked.deviceId, label: picked.label.trim() || "已选输出设备" };
}

export async function applyAudioOutput(audio: HTMLAudioElement, deviceId: string): Promise<void> {
  if (typeof audio.setSinkId !== "function") {
    if (deviceId) throw new Error("当前浏览器不能更换这条录音的输出设备。");
    return;
  }
  await audio.setSinkId(deviceId || "");
}
