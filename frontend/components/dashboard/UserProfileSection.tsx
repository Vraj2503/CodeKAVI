"use client";

import { ProfileAvatar } from "./ProfileAvatar";

interface UserProfileSectionProps {
  email: string;
  avatarUrl: string | null;
  fullName: string | null;
}

export function UserProfileSection({
  email,
  avatarUrl,
  fullName,
}: UserProfileSectionProps) {
  const name = fullName?.trim() ?? "";
  const address = email?.trim() ?? "";
  const displayName = name || address;

  if (!displayName) {
    return (
      <div className="db-id">
        <ProfileAvatar avatarUrl={null} name="?" />
        <span className="db-id__text">
          <span className="db-err" role="alert">
            Profile information unavailable.
          </span>
        </span>
      </div>
    );
  }

  return (
    <div className="db-id">
      <ProfileAvatar avatarUrl={avatarUrl} name={displayName} />

      <span className="db-id__text">
        <span className="db-id__name">{displayName}</span>
        {name && address && <span className="db-id__mail">{address}</span>}
      </span>
    </div>
  );
}

export default UserProfileSection;
