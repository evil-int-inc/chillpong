import { createActor } from "@/backend";
import {
  createActorWithConfig,
  loadConfig,
} from "@caffeineai/core-infrastructure";
import type { DerEncodedPublicKey } from "@icp-sdk/core/agent";
import {
  DelegationChain,
  DelegationIdentity,
  ECDSAKeyIdentity,
} from "@icp-sdk/core/identity";
import { Principal } from "@icp-sdk/core/principal";
import { Signer } from "@icp-sdk/signer";
import { PostMessageTransport } from "@icp-sdk/signer/web";
import { telegramSessionService } from "./telegram-session.service";

export type SignInMethod = "telegram" | "internetIdentity";

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export class BrowserSignInService {
  prepare() {
    return ECDSAKeyIdentity.generate();
  }

  approvalUrl(
    device: ECDSAKeyIdentity,
    method: SignInMethod,
    language: string,
  ) {
    const url = new URL("/authorize-device", window.location.origin);
    url.hash = new URLSearchParams({
      device: hex(device.getPublicKey().toDer()),
      method,
      language,
    }).toString();
    return url;
  }

  readRequest(): {
    key: DerEncodedPublicKey;
    method: SignInMethod;
    language: string | null;
  } | null {
    const params = new URLSearchParams(window.location.hash.slice(1));
    const device = params.get("device");
    const method = params.get("method");
    if (!device || !/^[a-f0-9]{182}$/.test(device)) return null;
    if (method !== "telegram" && method !== "internetIdentity") return null;
    // The URL contains only a public key. The corresponding private key
    // always stays in the Mini App.
    const key = Uint8Array.from(device.match(/../g)!, (byte) =>
      Number.parseInt(byte, 16),
    ) as DerEncodedPublicKey;
    return { key, method, language: params.get("language") };
  }

  async prepareInternetIdentity() {
    const config = await loadConfig();
    return new Signer({
      transport: new PostMessageTransport({
        url: new URL("/authorize", process.env.II_URL ?? "https://id.ai").href,
      }),
      derivationOrigin: config.ii_derivation_origin,
    });
  }

  async signInWithInternetIdentity(signer: Signer) {
    // Open the II window within the click. Keep the browser's regular
    // application session separate from this temporary approval session.
    await signer.openChannel();
    const key = await ECDSAKeyIdentity.generate();
    const chain = await signer.requestDelegation({
      publicKey: key.getPublicKey(),
      maxTimeToLive: 28_800_000_000_000n,
    });
    return DelegationIdentity.fromDelegation(key, chain);
  }

  async approve(
    identity: DelegationIdentity,
    deviceKey: DerEncodedPublicKey,
    method: SignInMethod,
  ) {
    const config = await loadConfig();
    const target = Principal.fromText(config.backend_canister_id);
    // The signed continuation can only authorize requests made by this
    // Mini App's key, and only to the ChillPong backend.
    const chain = await DelegationChain.create(
      identity,
      { toDer: () => deviceKey },
      new Date(Date.now() + 8 * 60 * 60 * 1000),
      { previous: identity.getDelegation(), targets: [target] },
    );
    const code = hex(crypto.getRandomValues(new Uint8Array(6)));
    const actor = await createActorWithConfig(createActor, {
      agentOptions: { identity },
    });
    if (method === "internetIdentity") {
      await actor._initialize_access_control();
    }
    await actor.approveBrowserSignIn(
      deviceKey,
      code,
      JSON.stringify(chain.toJSON()),
    );
    return code;
  }

  async redeem(device: ECDSAKeyIdentity, code: string, method: SignInMethod) {
    const actor = await createActorWithConfig(createActor, {
      agentOptions: { identity: device },
    });
    const grant = await actor.readBrowserSignIn(code);
    if (!grant || grant.telegram !== (method === "telegram")) return null;
    return telegramSessionService.withPersistence(
      device,
      DelegationChain.fromJSON(grant.chain),
      grant.memberId.toText(),
      method,
    );
  }
}

export const browserSignInService = new BrowserSignInService();
