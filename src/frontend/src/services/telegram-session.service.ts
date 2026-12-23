import {
  type Backend,
  type LinkRequest,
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

interface Challenge {
  key: ECDSAKeyIdentity;
  actor: Backend;
  request: LinkRequest;
}

interface SavedSession {
  key: CryptoKeyPair;
  chain: string;
  memberId: string;
}

export interface TelegramSession {
  identity: DelegationIdentity;
  actor: Backend;
  profile: User;
  expiresAt: number;
}

export class TelegramSessionService {
  private storage = new IdbStorage({ dbName: "chillpong-telegram" });

  async prepare(): Promise<Challenge> {
    // Never register this short-lived signer as a member.
    const key = await ECDSAKeyIdentity.generate();
    const actor = await createActorWithConfig(createActor, {
      agentOptions: { identity: key },
    });
    return { key, actor, request: await actor.startTelegramSignIn() };
  }

  async complete({ key, actor }: Challenge, token: string) {
    const publicKey = key.getPublicKey().toDer();
    const grant = await actor.completeTelegramSignIn(token, publicKey);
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
    const session = await this.connect(key, chain, memberId);
    // Persist the non-exportable browser key and scoped delegation together.
    // The Telegram ID token is single-use and never goes into browser storage.
    const saved: SavedSession = {
      key: key.getKeyPair(),
      chain: JSON.stringify(chain.toJSON()),
      memberId,
    };
    await this.storage.set("session", saved).catch(() => undefined);
    return session;
  }

  async restore(): Promise<TelegramSession | null> {
    try {
      const saved = await this.storage.get<SavedSession>("session");
      if (!saved) return null;
      const chain = DelegationChain.fromJSON(saved.chain);
      if (!isDelegationValid(chain)) {
        await this.clear();
        return null;
      }
      return await this.connect(
        await ECDSAKeyIdentity.fromKeyPair(saved.key),
        chain,
        saved.memberId,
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
  ): Promise<TelegramSession> {
    const { backend_canister_id: scope } = await loadConfig();
    if (!isDelegationValid(chain, { scope }))
      throw new Error("Invalid Telegram session");
    const identity = DelegationIdentity.fromDelegation(key, chain);
    const actor = await createActorWithConfig(createActor, {
      agentOptions: { identity },
    });
    // Let the replica validate the signed request and the backend resolve
    // the current link. A revoked alias must never restore a member session.
    const profile = await actor.getCallerProfile();
    if (!profile || profile.id.toText() !== memberId) {
      await this.clear();
      throw new Error("Invalid Telegram session");
    }
    const expiresAt = Number(
      chain.delegations[0]!.delegation.expiration / 1_000_000n,
    );
    return { identity, actor, profile, expiresAt };
  }

  clear() {
    return this.storage.remove("session").catch(() => undefined);
  }
}

export const telegramSessionService = new TelegramSessionService();
