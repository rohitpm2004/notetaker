import { CaptureProviderType } from '../types.js';
import { ExistingSelfHostedBotProvider } from './ExistingSelfHostedBotProvider.js';
import { MeetingCaptureProvider } from './MeetingCaptureProvider.js';
import { NativeGoogleMeetArtifactProvider } from './NativeGoogleMeetArtifactProvider.js';
import { RecallMeetingProvider } from './RecallMeetingProvider.js';

export class ProviderRegistry {
  private readonly providers = new Map<CaptureProviderType, MeetingCaptureProvider>();

  constructor(providers?: MeetingCaptureProvider[]) {
    const defaults: MeetingCaptureProvider[] = providers || [
      new ExistingSelfHostedBotProvider(),
      new RecallMeetingProvider(),
      new NativeGoogleMeetArtifactProvider(),
    ];
    for (const p of defaults) {
      this.providers.set(p.name, p);
    }
  }

  public get(type: CaptureProviderType): MeetingCaptureProvider {
    return this.providers.get(type) || this.providers.get('SELF_HOSTED')!;
  }

  public resolveForOrg(preferred?: CaptureProviderType): MeetingCaptureProvider {
    if (preferred) {
      const candidate = this.providers.get(preferred);
      if (candidate && candidate.isConfigured()) return candidate;
    }
    const envPreferred = (process.env.CAPTURE_PROVIDER || 'SELF_HOSTED').toUpperCase() as CaptureProviderType;
    const envCandidate = this.providers.get(envPreferred);
    if (envCandidate && envCandidate.isConfigured()) return envCandidate;
    return this.providers.get('SELF_HOSTED')!;
  }

  public listStatus(): Array<{ name: CaptureProviderType; configured: boolean }> {
    return Array.from(this.providers.values()).map((p) => ({
      name: p.name,
      configured: p.isConfigured(),
    }));
  }
}
