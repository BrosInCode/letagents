export declare const DESKTOP_RELEASE_EVENT: 'desktop_release';

export interface DesktopReleaseAnnouncement {
  version: string;
}

export declare function parseDesktopReleaseAnnouncement(value: unknown): DesktopReleaseAnnouncement | null;
