import * as fs from "node:fs";
import * as path from "node:path";
import type { SharedMemberInfo } from "../shared/types.ts";

export interface ConnectedClient {
  deviceId: string;
  name: string;
  platform?: string;
}

type DeviceLabel = { deviceName: string; devicePlatform?: string };

// Keep display metadata separate from authentication and never persist raw Remote IDs.
export class MemberDevices {
  private readonly labels = new Map<string, DeviceLabel>();

  constructor(private readonly file: string) {
    try {
      const records = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const [id, value] of Object.entries(records)) {
        if (!/^dsh-[a-f0-9]{64}$/.test(id) || !value || typeof value !== "object") continue;
        const { deviceName, devicePlatform } = value as Partial<DeviceLabel>;
        if (typeof deviceName === "string" && deviceName.trim()) {
          this.labels.set(id, { deviceName, ...(typeof devicePlatform === "string" ? { devicePlatform } : {}) });
        }
      }
    } catch {
      // Missing or unreadable display metadata must not block sharing.
    }
  }

  remember(id: string, client: ConnectedClient) {
    const deviceName = client.name?.trim();
    if (!deviceName || deviceName === client.deviceId) return;
    const devicePlatform = client.platform?.trim() || undefined;
    const previous = this.labels.get(id);
    if (previous?.deviceName === deviceName && previous.devicePlatform === devicePlatform) return;
    this.labels.set(id, { deviceName, devicePlatform });
    this.save();
  }

  forget(id: string) {
    if (this.labels.delete(id)) this.save();
  }

  describe(member: SharedMemberInfo): SharedMemberInfo {
    const label = member.isDevice && this.labels.get(member.id);
    return label ? { ...member, ...label } : member;
  }

  private save() {
    const tmp = this.file + "." + process.pid + ".tmp";
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.labels)), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      // Continue using the in-memory names when the profile is read-only.
    }
  }
}
