import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { withAuth } from "@workos-inc/authkit-nextjs";
import { AccountSignOutButton } from "@/components/auth/AccountSignOutButton";
import { AccountGitHubConnection } from "@/components/auth/AccountGitHubConnection";
import { AgentOptInCard } from "@/components/auth/AgentOptInCard";
import { agentMissingEnvVarNames, isAgentFeatureConfigured } from "@/lib/agent";
import { readAgentOptIn } from "@/lib/agent/metadata";
import { readAgentSpendUsage } from "@/lib/agent/spend";
import { devOnlyMissingEnvVarNames } from "@/lib/env/deployment";

import { AppShell } from "@/components/shell/AppShell";
import buttonStyles from "@/components/ui/button.module.css";
import { OverflowText } from "@/components/ui/OverflowText";
import { Surface } from "@/components/ui/Surface";
import { isAuthConfigured } from "@/lib/auth";
import { profileDisplayName, profileInitial } from "@/lib/auth/profile-label";
import { toPublicUser } from "@/lib/auth/session";
import { CommitColumnPreferences } from "./CommitColumnPreferences";
import styles from "./account.module.css";

export const metadata: Metadata = {
  title: "Account",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

function AccountFrame({ children }: { children: ReactNode }) {
  return (
    <AppShell>
      <div className={styles.page}>
        <h1 className={styles.title}>Account</h1>
        {children}
      </div>
    </AppShell>
  );
}

/**
 * Account: profile + connections. No marketing chrome, no multi-repo
 * switcher (COA-201). GitHub App connect is COA-202.
 */
export default async function AccountPage({
  searchParams,
}: {
  searchParams: Promise<{ github?: string }>;
}) {
  const params = await searchParams;

  if (!isAuthConfigured()) {
    return (
      <AccountFrame>
        <Surface level={1}>
          <p className={styles.copy}>
            WorkOS isn’t configured in this environment. Set the <code>WORKOS_*</code>{" "}
            variables (see <code>.env.example</code>) to enable sign-in.
          </p>
        </Surface>
      </AccountFrame>
    );
  }

  const { user } = await withAuth({ ensureSignedIn: false });

  if (!user) {
    return (
      <AccountFrame>
        <Surface level={1}>
          <p className={styles.copy}>
            Sign in with email, GitHub, or Google. Public repos don’t need an account.
          </p>
          <div className={styles.actions}>
            <Link
              className={`${buttonStyles.button} ${buttonStyles.primary}`}
              href="/sign-in?returnTo=%2Faccount"
              prefetch={false}
            >
              Sign in
            </Link>
            <Link
              className={`${buttonStyles.button} ${buttonStyles.ghost}`}
              href="/sign-up?returnTo=%2Faccount"
              prefetch={false}
            >
              Create account
            </Link>
          </div>
        </Surface>
      </AccountFrame>
    );
  }

  const publicUser = toPublicUser(user);
  const agentOptIn = await readAgentOptIn(user.id);
  const agentConfigured = isAgentFeatureConfigured();
  const agentMissingEnvVars = agentConfigured
    ? undefined
    : devOnlyMissingEnvVarNames(agentMissingEnvVarNames());
  const agentUsage = agentConfigured
    ? await readAgentSpendUsage(user.id)
    : { available: false as const };
  const hasName = Boolean(publicUser.firstName?.trim() || publicUser.lastName?.trim());
  return (
    <AccountFrame>
      <section aria-label="Profile">
        <Surface level={1} padded={false} className={styles.identity}>
          <span className={styles.avatar} aria-hidden="true">
            {publicUser.profilePictureUrl ? (
              <img
                className={styles.avatarImage}
                src={publicUser.profilePictureUrl}
                alt=""
                width={48}
                height={48}
                referrerPolicy="no-referrer"
              />
            ) : (
              profileInitial(publicUser)
            )}
          </span>
          <p className={styles.name}>
            {hasName ? profileDisplayName(publicUser) : <OverflowText text={publicUser.email} />}
          </p>
          {hasName && (
            <p className={styles.email}>
              <OverflowText text={publicUser.email} />
            </p>
          )}
          <AccountSignOutButton />
        </Surface>
      </section>

      <section className={styles.connections} aria-labelledby="preferences-heading">
        <h2 id="preferences-heading" className={styles.eyebrow}>
          Preferences
        </h2>
        <Surface level={1}>
          <CommitColumnPreferences />
        </Surface>
      </section>

      <section className={styles.connections} aria-labelledby="agent-heading">
        <h2 id="agent-heading" className={styles.eyebrow}>
          Agent
        </h2>
        <AgentOptInCard
          initialEnabled={agentOptIn}
          configured={agentConfigured}
          missingEnvVars={agentMissingEnvVars}
          usage={agentUsage}
        />
      </section>

      <section className={styles.connections} aria-labelledby="connections-heading">
        <h2 id="connections-heading" className={styles.eyebrow}>
          Connections
        </h2>
        <AccountGitHubConnection workosUserId={user.id} status={params.github} />
      </section>
    </AccountFrame>
  );
}
