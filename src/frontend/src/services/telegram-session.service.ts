import {
  type Backend,
  type LinkRequest,
  type SignIn,
  type User,
  createActor,
} from "@/backend";
import {
  createActorWithConfig,
  loadConfig,
} from "@caffeineai/core-infrastructure";
import { IdbStorage } from "@icp-sdk/auth/client";
import type { DerEncodedPublicKey, Signature } from "@icp-sdk/core/agent";
import {
  Delegation,
  DelegationChain,
  DelegationIdentity,
  ECDSAKeyIdentity,
  isDelegationValid,
} from "@icp-sdk/core/identity";

interface SignInDevice {
  key: ECDSAKeyIdentity;
  actor: Backend;
}

interface Challenge extends SignInDevice {
  request: LinkRequest;
}

interface SavedSession {
  key: CryptoKeyPair;
  chain: string;
  memberId: string;
  method?: "telegram" | "internetIdentity";
}

export interface AppSession {
  persist?: () => Promise<void>;
  identity: DelegationIdentity;
  actor: Backend;
  profile: User | null;
  memberId?: string;
  method?: "telegram" | "internetIdentity";
  expiresAt: number;
}

export class TelegramSessionService {
  private storage = new IdbStorage({ dbName: "chillpong-telegram" });
  // Keep the launch bound to the same signer across retries and sign-out.
  // The signed launch data itself is never written to storage.
  private miniAppDevice?: Promise<SignInDevice>;

  private async prepareDevice(): Promise<SignInDevice> {
    // Never register this short-lived signer as a member.
    const key = await ECDSAKeyIdentity.generate();
    const actor = await createActorWithConfig(createActor, {
      agentOptions: { identity: key },
    });
    return { key, actor };
  }

  async prepare(): Promise<Challenge> {
    const device = await this.prepareDevice();
    return { ...device, request: await device.actor.startTelegramSignIn() };
  }

  async recoverLegacyAccount(prepared: Challenge, token: string) {
    await prepared.actor.recoverLegacyTelegramAccount(token);
  }
  async complete(prepared: Challenge, token: string) {
    const grant = await prepared.actor.completeTelegramSignIn(
      token,
      prepared.key.getPublicKey().toDer(),
    );
    return this.finish(prepared, grant);
  }

  private miniAppSignInDevice() {
    this.miniAppDevice ??= this.prepareDevice().catch((error: unknown) => {
      this.miniAppDevice = undefined;
      throw error;
    });
    return this.miniAppDevice;
  }

  async prepareMiniAppLaunch(fields: [string, string][]) {
    const device = await this.miniAppSignInDevice();
    await device.actor.prepareTelegramMiniAppLaunch(
      fields,
      device.key.getPublicKey().toDer(),
    );
  }

  async signInMiniApp(fields: [string, string][]) {
    const device = await this.miniAppSignInDevice();
    const result = await device.actor.signInWithTelegramMiniApp(
      fields,
      device.key.getPublicKey().toDer(),
    );
    if (result.__kind__ === "signedIn") {
      return {
        status: "signedIn" as const,
        session: await this.finish(device, result.signedIn),
      };
    }
    return { status: result.__kind__ };
  }

  private async finish(
    { key, actor }: SignInDevice,
    grant: SignIn,
  ): Promise<AppSession> {
    const publicKey = key.getPublicKey().toDer();
    // A query can reach a replica that has not yet certified the update.
    // Retry only the read, never the single-use proof.
    const signature = await actor
      .getTelegramSignInSignature()
      .catch(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return actor.getTelegramSignInSignature();
      });
    const chain = DelegationChain.fromDelegations(
      [
        {
          delegation: new Delegation(publicKey, grant.expiration, [
            grant.target,
          ]),
          signature: signature as Signature,
        },
      ],
      grant.publicKey as DerEncodedPublicKey,
    );
    const memberId = grant.memberId.toText();
    return this.withPersistence(key, chain, memberId, "telegram");
  }

  async withPersistence(
    key: ECDSAKeyIdentity,
    chain: DelegationChain,
    memberId: string,
    method: "telegram" | "internetIdentity",
  ): Promise<AppSession> {
    const session = await this.connect(key, chain, memberId, method);
    // Persist the non-exportable browser key and scoped delegation together.
    // The Telegram ID token is single-use and never goes into browser storage.
    const saved: SavedSession = {
      key: key.getKeyPair(),
      chain: JSON.stringify(chain.toJSON()),
      memberId,
      method,
    };
    // Only an active attempt may commit a session. A suspended IndexedDB
    // transaction in a WebView must not hold the dialog open after approval.
    return {
      ...session,
      persist: () => this.storage.set("session", saved).catch(() => undefined),
    };
  }

  async restore(): Promise<AppSession | null> {
    try {
      const saved = await this.storage.get<SavedSession>("session");
      if (!saved) return null;
      const chain = DelegationChain.fromJSON(saved.chain);
      if (!isDelegationValid(chain)) {
        return null;
      }
      return await this.connect(
        await ECDSAKeyIdentity.fromKeyPair(saved.key),
        chain,
        saved.memberId,
        saved.method ?? "telegram",
      );
    } catch {
      // Storage may be blocked or the backend may be temporarily unreachable.
      return null;
    }
  }

  private async connect(
    key: ECDSAKeyIdentity,
    chain: DelegationChain,
    memberId: string,
    method: "telegram" | "internetIdentity",
  ): Promise<AppSession> {
    const { backend_canister_id: scope } = await loadConfig();
    if (!isDelegationValid(chain, { scope }))
      throw new Error("Invalid Telegram session");
    const identity = DelegationIdentity.fromDelegation(key, chain);
    const deviceKey = key.getPublicKey().toDer();
    const delegatedKey = chain.delegations.at(-1)?.delegation.pubkey;
    if (
      delegatedKey?.length !== deviceKey.length ||
      !delegatedKey.every((value, index) => value === deviceKey[index])
    ) {
      throw new Error("The sign-in delegation belongs to another device");
    }
    const actor = await createActorWithConfig(createActor, {
      agentOptions: { identity },
    });
    // Let the replica validate the signed request and the backend resolve
    // the current link. A revoked alias must never restore a member session.
    const profile = await actor.getCallerProfile();
    if (
      method === "telegram"
        ? profile?.id.toText() !== memberId
        : identity.getPrincipal().toText() !== memberId
    ) {
      throw new Error("Invalid sign-in session");
    }
    const expiresAt = Number(
      Math.min(
        ...chain.delegations.map(({ delegation }) =>
          Number(delegation.expiration / 1_000_000n),
        ),
      ),
    );
    return { identity, actor, profile, expiresAt, memberId, method };
  }

  clear() {
    return this.storage.remove("session").catch(() => undefined);
  }
}

export const telegramSessionService = new TelegramSessionService();
