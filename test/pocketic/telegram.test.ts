import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { type Actor, PocketIc, SubnetStateType, createIdentity } from "@dfinity/pic";
import type { PocketIcClient } from "@dfinity/pic/dist/pocket-ic-client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
	LinkRequest,
	SignIn,
	User,
	_SERVICE,
} from "../../src/frontend/src/declarations/backend.did";
import { idlFactory } from "../../src/frontend/src/declarations/backend.did.js";

const owner = createIdentity("telegram-test-owner").getPrincipal();
const member = createIdentity("telegram-test-member").getPrincipal();
const require = createRequire(import.meta.url);
const picRequire = createRequire(require.resolve("@dfinity/pic"));
const { IDL } = picRequire("@icp-sdk/core/candid");
const anonymous: typeof owner = picRequire(
	"@icp-sdk/core/principal",
).Principal.anonymous();
const { publicKey, privateKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
});
const jwk = publicKey.export({ format: "jwk" });
const privateJwk = privateKey.export({ format: "jwk" });
const keyId = "telegram-test-key";
const keys = JSON.stringify({
	keys: [{ ...jwk, alg: "RS256", kid: keyId, use: "sig" }],
});
const clientId = "8851986381";
const avatarUrl = "https://cdn.telegram.org/file/test-avatar.jpg?size=320";
let pic: PocketIc;
let actor: Actor<_SERVICE>;
let canisterId: typeof owner;

function encode(value: unknown) {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function claims(request: LinkRequest, overrides: Record<string, unknown> = {}) {
	const issuedAt = Number(request.expiresAt / 1_000_000_000n) - 300;
	return {
		iss: "https://oauth.telegram.org",
		aud: request.clientId,
		sub: "123456789",
		id: 279058398,
		iat: issuedAt,
		exp: issuedAt + 3_600,
		nonce: request.nonce,
		preferred_username: "Telegram_Player",
		picture: avatarUrl,
		...overrides,
	};
}

function token(
	request: LinkRequest,
	overrides: Record<string, unknown> = {},
	headerOverrides: Record<string, unknown> = {},
) {
	const message = `${encode({ alg: "RS256", kid: keyId, ...headerOverrides })}.${encode(claims(request, overrides))}`;
	return `${message}.${sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url")}`;
}

function integer(bytes: Buffer) {
	return BigInt(`0x${bytes.toString("hex")}`);
}

function modularPower(base: bigint, exponent: bigint, modulus: bigint) {
	let result = 1n;
	let factor = base % modulus;
	let power = exponent;
	while (power > 0n) {
		if (power % 2n === 1n) result = (result * factor) % modulus;
		power /= 2n;
		factor = (factor * factor) % modulus;
	}
	return result;
}

// Build malformed PKCS#1 encoded messages and sign with the actual RSA private
// exponent. These catch verifiers that only compare a digest at the tail.
function malformedPaddingToken(
	request: LinkRequest,
	mutate: (encoded: Buffer) => void,
) {
	const message = `${encode({ alg: "RS256", kid: keyId })}.${encode(claims(request))}`;
	const digest = createHash("sha256").update(message).digest();
	const digestInfo = Buffer.concat([
		Buffer.from("3031300d060960864801650304020105000420", "hex"),
		digest,
	]);
	const encoded = Buffer.alloc(256, 0xff);
	encoded[0] = 0;
	encoded[1] = 1;
	encoded[256 - digestInfo.length - 1] = 0;
	digestInfo.copy(encoded, 256 - digestInfo.length);
	mutate(encoded);
	const signed = modularPower(
		integer(encoded),
		integer(Buffer.from(privateJwk.d!, "base64url")),
		integer(Buffer.from(privateJwk.n!, "base64url")),
	);
	const signature = Buffer.from(signed.toString(16).padStart(512, "0"), "hex");
	return `${message}.${signature.toString("base64url")}`;
}

async function completeWithKeys(
	idToken: string,
	body = keys,
	statusCode = 200,
	beforeResponse?: () => Promise<void>,
) {
	return completeWithOutcall<User>("completeTelegramLink", owner, [idToken], body, statusCode, beforeResponse);
}

async function completeWithOutcall<T>(
	name: "completeTelegramLink" | "completeTelegramSignIn",
	sender: typeof owner,
	args: [string] | [string, Uint8Array],
	body = keys,
	statusCode = 200,
	beforeResponse?: () => Promise<void>,
) {
	// PocketIC 0.23's DeferredActor only resolves its async promise executor,
	// losing rejected calls. Use the same submit/await client directly so the
	// outcall can be mocked before ingress polling, with rejects propagated.
	const client = (pic as unknown as { client: PocketIcClient }).client;
	const service = idlFactory({ IDL });
	const method = service._fields.find(
		([methodName]) => methodName === name,
	)![1];
	const submitted = await client.submitCall({
		canisterId,
		sender,
		method: name,
		payload: new Uint8Array(IDL.encode(method.argTypes, args)),
	});
	let pending = await pic.getPendingHttpsOutcalls();
	for (let round = 0; pending.length === 0 && round < 8; round++) {
		await pic.tick(1);
		pending = await pic.getPendingHttpsOutcalls();
	}
	expect(pending).toHaveLength(1);
	expect(pending[0].url).toBe(
		"https://oauth.telegram.org/.well-known/jwks.json",
	);
	if (beforeResponse) await beforeResponse();
	await pic.mockPendingHttpsOutcall({
		requestId: pending[0].requestId,
		subnetId: pending[0].subnetId,
		response: {
			type: "success",
			statusCode,
			body: new TextEncoder().encode(body),
			headers: [["Date", "irrelevant varying timestamp"]],
		},
	});
	const response = await client.awaitCall(submitted);
	return IDL.decode(method.retTypes, response.body)[0] as T;
}

async function nextRequest(principal = owner) {
	await pic.advanceTime(6_000);
	await pic.tick();
	actor.setPrincipal(principal);
	return actor.startTelegramLink();
}

beforeAll(async () => {
	pic = await PocketIc.create(process.env.POCKET_IC_URL ?? "", {
		nns: { state: { type: SubnetStateType.New } },
		application: [{ state: { type: SubnetStateType.New } }],
	});
	const fixture = await pic.setupCanister<_SERVICE>({
		idlFactory,
		wasm: process.env.BACKEND_WASM ?? "",
	});
	actor = fixture.actor;
	canisterId = fixture.canisterId;
});

beforeEach(async () => {
	// Reinstall the real production canister between cases; allow its IC
	// installation instruction allowance to refill first.
	await pic.advanceTime(600_000);
	await pic.tick(10);
	await pic.reinstallCode({
		canisterId,
		wasm: process.env.BACKEND_WASM ?? "",
	});
	actor.setPrincipal(owner);
	await actor._initialize_access_control();
	await actor.bootstrapOwner();
	await actor.createUser(owner, {
		displayName: "Existing Player Name",
		username: "existing_name",
		bio: ["Keep this bio"],
	});
	await actor.createUser(member, {
		displayName: "Other Member",
		username: "other_member",
		bio: [],
	});
	actor.setPrincipal(member);
	await actor._initialize_access_control();
	actor.setPrincipal(owner);
	await actor.setTelegramLinkConfig([clientId]);
});

afterAll(async () => {
	if (pic) await pic.tearDown();
});

describe("verified Telegram profile linking", () => {
	it.each([undefined, null, "", "12.5", "0", -1, 1.5, "4503599627370496"])(
		"fails atomically when Telegram has no valid numeric ID (%j)",
		async (id) => {
			const request = await actor.startTelegramLink();
			await expect(actor.completeTelegramLink(token(request, { id })))
				.rejects.toThrow(/Telegram did not provide a valid user ID/);
			expect(await actor.getCallerTelegramLink()).toEqual([]);
			expect((await actor.getCallerProfile())[0]?.username).toBe("existing_name");
		},
	);

	it("accepts a Telegram RS256 token and replaces an existing username while preserving principal, name, role, and bio", async () => {
		const request = await actor.startTelegramLink();
		const saved = await completeWithKeys(token(request));
		expect(saved.username).toBe("telegram_player");
		expect(saved.displayName).toBe("Existing Player Name");
		expect(saved.id.toText()).toBe(owner.toText());
		expect(saved.role).toEqual([{ admin: null }]);
		expect(saved.bio).toEqual(["Keep this bio"]);
		expect(saved.avatarUrl).toEqual([avatarUrl]);
		expect((await actor.getCallerProfile())[0]?.avatarUrl).toEqual([avatarUrl]);
		expect(
			(await actor.listUsersWithRoles()).find(
				(user) => user.id.toText() === owner.toText(),
			)?.avatarUrl,
		).toEqual([avatarUrl]);
		expect(await actor.getUserByUsername("existing_name")).toEqual([]);
		expect(
			(await actor.getUserByUsername("TELEGRAM_PLAYER"))[0]?.id.toText(),
		).toBe(owner.toText());
		expect((await actor.getCallerTelegramLink())[0]).toMatchObject({
			subject: "123456789",
			username: "telegram_player",
		});
	});

	it.each([
		["missing", undefined],
		["non-string", { url: avatarUrl }],
		["empty", ""],
		["non-HTTPS", "http://cdn.telegram.org/photo.jpg"],
		["script", "javascript:alert(1)"],
		["data URL", "data:image/png;base64,AAAA"],
		["credentials", "https://trusted.example@attacker.example/photo.jpg"],
		["missing host", "https:///photo.jpg"],
		["invalid host", "https://bad_host.example/photo.jpg"],
		["invalid port", "https://cdn.telegram.org:99999/photo.jpg"],
		["backslash", "https://cdn.telegram.org\\@attacker.example/photo.jpg"],
		["control character", "https://cdn.telegram.org/\nphoto.jpg"],
		["oversized", `https://cdn.telegram.org/${"a".repeat(2048)}`],
	])(
		"links successfully without an avatar for a %s picture claim",
		async (_description, picture) => {
			const request = await actor.startTelegramLink();
			const saved = await completeWithKeys(token(request, { picture }));
			expect(saved.username).toBe("telegram_player");
			expect(saved.avatarUrl).toEqual([]);
			expect((await actor.getCallerProfile())[0]?.avatarUrl).toEqual([]);
		},
	);

	it("projects current linked member avatars to the player directory and every tournament response", async () => {
		const room = await actor.createTournament({
			title: "Avatar cup",
			description: "",
			venue: "ChillPong",
			startsAt: 1n,
			format: { singles: null },
			capacity: 8n,
			status: { upcoming: null },
		});
		const player = await actor.createPlayer({
			name: "Linked player",
			skillLevel: 3n,
		});
		expect(player.avatarUrl).toEqual([]);
		await actor.applyTournamentCommand(room.id, {
			addExistingPlayer: { globalPlayerId: player.id },
		});
		const request = await actor.startTelegramLink();
		await completeWithKeys(token(request));
		const linked = await actor.linkPlayerToUser(player.id, owner);
		expect(linked.avatarUrl).toEqual([avatarUrl]);
		expect(
			(await actor.listPlayers()).find((entry) => entry.id === player.id)
				?.avatarUrl,
		).toEqual([avatarUrl]);
		expect(
			(await actor.getTournamentState(room.id))[0]?.players[0],
		).toMatchObject({ userId: [owner], avatarUrl: [avatarUrl] });
		const command = await actor.applyTournamentCommand(room.id, {
			configure: { elimination: { singleElimination: null }, tableCount: 2n },
		});
		expect(command.players[0]?.avatarUrl).toEqual([avatarUrl]);
		const next = await nextRequest();
		const nextAvatar = "https://cdn.telegram.org/file/replaced.jpg";
		await actor.completeTelegramLink(token(next, { picture: nextAvatar }));
		expect(
			(await actor.getTournamentState(room.id))[0]?.players[0]?.avatarUrl,
		).toEqual([nextAvatar]);
		expect(
			(
				await actor.updatePlayer(player.id, {
					name: "Updated linked player",
					skillLevel: 4n,
				})
			).avatarUrl,
		).toEqual([nextAvatar]);
		expect((await actor.unlinkPlayerFromUser(player.id)).avatarUrl).toEqual([]);
		expect(
			(await actor.getTournamentState(room.id))[0]?.players[0],
		).toMatchObject({ userId: [], avatarUrl: [] });
		expect((await actor.getCallerProfile())[0]?.avatarUrl).toEqual([
			nextAvatar,
		]);
	});

	it("clears an imported avatar when a newly verified Telegram profile no longer shares a picture", async () => {
		const request = await actor.startTelegramLink();
		await completeWithKeys(token(request));
		const next = await nextRequest();
		const saved = await actor.completeTelegramLink(
			token(next, { picture: undefined }),
		);
		expect(saved.avatarUrl).toEqual([]);
		expect((await actor.getCallerProfile())[0]?.avatarUrl).toEqual([]);
	});

	it("consumes the nonce and rejects replay of a successful link", async () => {
		const request = await actor.startTelegramLink();
		const proof = token(request);
		await completeWithKeys(proof);
		await expect(actor.completeTelegramLink(proof)).rejects.toThrow(
			/Start Telegram linking/,
		);
	});

	it("binds the challenge to the authenticated principal", async () => {
		const request = await actor.startTelegramLink();
		actor.setPrincipal(member);
		await actor.startTelegramLink();
		await expect(actor.completeTelegramLink(token(request))).rejects.toThrow(
			/verification did not match/,
		);
		expect(await actor.getCallerTelegramLink()).toEqual([]);
	});

	it.each([
		["issuer", { iss: "https://attacker.example" }, /issuer/],
		["audience", { aud: "123" }, /another app/],
		["nonce", { nonce: "not-the-issued-nonce" }, /verification did not match/],
		[
			"missing username",
			{ preferred_username: undefined },
			/Set a Telegram username/,
		],
		[
			"invalid username",
			{ preferred_username: "bad-handle" },
			/valid Telegram username/,
		],
		["account ID", { sub: "malformed-account" }, /account ID/],
	])(
		"rejects invalid %s before making an HTTPS outcall",
		async (_label, override, error) => {
			const request = await actor.startTelegramLink();
			await expect(
				actor.completeTelegramLink(token(request, override)),
			).rejects.toThrow(error);
			expect(await pic.getPendingHttpsOutcalls()).toEqual([]);
			expect((await actor.getCallerProfile())[0]?.username).toBe(
				"existing_name",
			);
		},
	);

	it("rejects an expired token and a future issue time", async () => {
		const request = await actor.startTelegramLink();
		const now = Number(request.expiresAt / 1_000_000_000n) - 300;
		await expect(
			actor.completeTelegramLink(token(request, { exp: now - 1 })),
		).rejects.toThrow(/timestamp/);
		await expect(
			actor.completeTelegramLink(token(request, { iat: now + 120 })),
		).rejects.toThrow(/timestamp/);
	});

	it("expires linking challenges even if the JWT itself is unexpired", async () => {
		const request = await actor.startTelegramLink();
		await pic.advanceTime(301_000);
		await pic.tick();
		await expect(actor.completeTelegramLink(token(request))).rejects.toThrow(
			/link expired/,
		);
	});

	it("rechecks token expiration after the Telegram keys request completes", async () => {
		const request = await actor.startTelegramLink();
		const now = Number(request.expiresAt / 1_000_000_000n) - 300;
		await expect(
			completeWithKeys(
				token(request, { exp: now + 2 }),
				keys,
				200,
				async () => {
					await pic.advanceTime(3_000);
					await pic.tick();
				},
			),
		).rejects.toThrow(/timestamp/);
		expect((await actor.getCallerProfile())[0]?.username).toBe("existing_name");
		expect(await actor.getCallerTelegramLink()).toEqual([]);
	});

	it("invalidates an in-flight proof if an admin changes the Login client", async () => {
		const request = await actor.startTelegramLink();
		await expect(
			completeWithKeys(token(request), keys, 200, async () => {
				await actor.setTelegramLinkConfig(["1234567890"]);
			}),
		).rejects.toThrow(/verification did not match/);
		expect((await actor.getCallerProfile())[0]?.username).toBe("existing_name");
		expect(await actor.getCallerTelegramLink()).toEqual([]);
	});

	it("rejects all non-RS256 algorithms and critical-header extensions", async () => {
		const request = await actor.startTelegramLink();
		for (const alg of ["none", "HS256", "ES256", "EdDSA"]) {
			await expect(
				actor.completeTelegramLink(token(request, {}, { alg })),
			).rejects.toThrow(/RS256/);
		}
		await expect(
			actor.completeTelegramLink(token(request, {}, { crit: ["b64"] })),
		).rejects.toThrow(/Unsupported/);
	});

	it("rejects duplicate claim keys instead of accepting a parser-dependent nonce", async () => {
		const request = await actor.startTelegramLink();
		const payload = JSON.stringify(claims(request)).replace(
			/}$/,
			',"nonce":"other"}',
		);
		const message = `${encode({ alg: "RS256", kid: keyId })}.${Buffer.from(payload).toString("base64url")}`;
		const proof = `${message}.${sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url")}`;
		await expect(actor.completeTelegramLink(proof)).rejects.toThrow(
			/Duplicate/,
		);
	});

	it("rejects a token signed with an unrelated RSA key", async () => {
		const request = await actor.startTelegramLink();
		const before = (await actor.getCallerProfile())[0];
		const message = token(request, {
			picture: "https://attacker.example/avatar.jpg",
		})
			.split(".")
			.slice(0, 2)
			.join(".");
		const unrelated = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const proof = `${message}.${sign("RSA-SHA256", Buffer.from(message), unrelated.privateKey).toString("base64url")}`;
		await expect(completeWithKeys(proof)).rejects.toThrow(
			/Invalid Telegram token signature/,
		);
		expect(await actor.getCallerTelegramLink()).toEqual([]);
		expect((await actor.getCallerProfile())[0]).toEqual(before);
	});

	it.each([
		[
			"block type",
			(encoded: Buffer) => {
				encoded[1] = 2;
			},
		],
		[
			"padding byte",
			(encoded: Buffer) => {
				encoded[15] = 0xfe;
			},
		],
		[
			"early separator",
			(encoded: Buffer) => {
				encoded[15] = 0;
			},
		],
		[
			"DER algorithm prefix",
			(encoded: Buffer) => {
				encoded[220] ^= 1;
			},
		],
		[
			"digest",
			(encoded: Buffer) => {
				encoded[255] ^= 1;
			},
		],
	])("rejects RSA signature with incorrect %s", async (_label, mutate) => {
		const request = await actor.startTelegramLink();
		await expect(
			completeWithKeys(malformedPaddingToken(request, mutate)),
		).rejects.toThrow(/Invalid Telegram token signature/);
	});

	it("rejects truncated signatures instead of accepting leading-zero normalization", async () => {
		const request = await actor.startTelegramLink();
		const parts = token(request).split(".");
		parts[2] = Buffer.from(parts[2], "base64url")
			.subarray(1)
			.toString("base64url");
		await expect(completeWithKeys(parts.join("."))).rejects.toThrow(
			/Invalid Telegram token signature/,
		);
	});

	it("rejects username conflicts atomically and retains the original username", async () => {
		await actor.updateUser(member, {
			displayName: "Other Member",
			username: "telegram_player",
			bio: [],
		});
		const request = await actor.startTelegramLink();
		await expect(completeWithKeys(token(request))).rejects.toThrow(
			/Username already taken/,
		);
		expect(await actor.getCallerTelegramLink()).toEqual([]);
		expect((await actor.getCallerProfile())[0]?.username).toBe("existing_name");
		expect(
			(await actor.getUserByUsername("telegram_player"))[0]?.id.toText(),
		).toBe(member.toText());
	});

	it("prevents the same Telegram account being linked to two principals", async () => {
		const request = await actor.startTelegramLink();
		await completeWithKeys(token(request));
		const otherRequest = await nextRequest(member);
		await expect(
			actor.completeTelegramLink(
				token(otherRequest, { preferred_username: "different_handle" }),
			),
		).rejects.toThrow(/already linked to another member/);
		expect((await actor.getCallerProfile())[0]?.username).toBe("other_member");
	});

	it("uses a fresh proof to sync a changed Telegram username and retires the previous username index", async () => {
		const request = await actor.startTelegramLink();
		await completeWithKeys(token(request));
		const next = await nextRequest();
		const saved = await actor.completeTelegramLink(
			token(next, { preferred_username: "NewTelegramName" }),
		);
		expect(saved.username).toBe("newtelegramname");
		expect(await actor.getUserByUsername("telegram_player")).toEqual([]);
		expect((await actor.getCallerTelegramLink())[0]?.username).toBe(
			"newtelegramname",
		);
	});

	it("does not repeatedly fetch paid HTTPS keys for arbitrary token key IDs", async () => {
		const request = await actor.startTelegramLink();
		await completeWithKeys(token(request));
		const next = await nextRequest();
		await expect(
			actor.completeTelegramLink(token(next, {}, { kid: "unknown-key" })),
		).rejects.toThrow(/verification key has changed/);
		expect(await pic.getPendingHttpsOutcalls()).toEqual([]);
		expect((await actor.getCallerProfile())[0]?.username).toBe(
			"telegram_player",
		);
	});

	it("accepts a 32-character verified Telegram username", async () => {
		const request = await actor.startTelegramLink();
		const username = "a".repeat(32);
		const saved = await completeWithKeys(
			token(request, { preferred_username: username }),
		);
		expect(saved.username).toBe(username);
	});

	it("unlinking releases the Telegram identity while keeping profile fields", async () => {
		const request = await actor.startTelegramLink();
		await completeWithKeys(token(request));
		const user = await actor.unlinkTelegram();
		expect(user.username).toBe("telegram_player");
		expect(user.displayName).toBe("Existing Player Name");
		expect(user.avatarUrl).toEqual([avatarUrl]);
		expect(await actor.getCallerTelegramLink()).toEqual([]);
		const next = await nextRequest(member);
		const linked = await actor.completeTelegramLink(
			token(next, { preferred_username: "different_handle" }),
		);
		expect(linked.id.toText()).toBe(member.toText());
	});

	it("invalidates an old challenge when the public client configuration changes", async () => {
		const request = await actor.startTelegramLink();
		await actor.setTelegramLinkConfig(["1234567890"]);
		await expect(actor.completeTelegramLink(token(request))).rejects.toThrow(
			/Start Telegram linking/,
		);
	});

	it("only admins can configure Telegram and anonymous callers cannot link or unlink", async () => {
		actor.setPrincipal(member);
		await expect(actor.setTelegramLinkConfig(["123"])).rejects.toThrow(
			/Unauthorized/,
		);
		actor.setPrincipal(anonymous);
		await expect(actor.startTelegramLink()).rejects.toThrow(/Sign in/);
		await expect(actor.completeTelegramLink("invalid")).rejects.toThrow(
			/Sign in/,
		);
		await expect(actor.unlinkTelegram()).rejects.toThrow(/Sign in/);
		expect(await actor.getCallerTelegramLink()).toEqual([]);
	});

	it("validates public client IDs and allows administrators to disable linking", async () => {
		for (const invalid of [
			"0",
			"a-secret-is-not-a-client-id",
			"9007199254740992",
		]) {
			await expect(actor.setTelegramLinkConfig([invalid])).rejects.toThrow(
				/Invalid Telegram/,
			);
		}
		await actor.setTelegramLinkConfig([]);
		await expect(actor.startTelegramLink()).rejects.toThrow(/not configured/);
	});

	it("fails closed when Telegram keys are unavailable", async () => {
		const request = await actor.startTelegramLink();
		await expect(
			completeWithKeys(token(request), "unavailable", 503),
		).rejects.toThrow(/temporarily unavailable/);
		expect((await actor.getCallerProfile())[0]?.username).toBe("existing_name");
	});

	it("rejects ambiguous key IDs and weak or unrelated JWKS", async () => {
		const request = await actor.startTelegramLink();
		const ambiguous = JSON.stringify({
			keys: [
				{ ...jwk, alg: "RS256", kid: keyId },
				{ ...jwk, alg: "RS256", kid: keyId },
			],
		});
		await expect(completeWithKeys(token(request), ambiguous)).rejects.toThrow(
			/temporarily unavailable/,
		);
	});

	it("normalizes HTTPS keys independently of metadata and response headers", async () => {
		const keyBody = JSON.stringify(
			{
				keys: [
					{ ...jwk, kid: keyId, alg: "RS256", ext: true, key_ops: ["verify"] },
				],
			},
			null,
			3,
		);
		const transformed = await actor.telegramKeysTransform({
			context: new Uint8Array(),
			response: {
				status: 200n,
				headers: [{ name: "Date", value: "one timestamp" }],
				body: new TextEncoder().encode(keyBody),
			},
		});
		expect(transformed.headers).toEqual([]);
		expect(JSON.parse(new TextDecoder().decode(transformed.body))).toEqual({
			keys: [{ alg: "RS256", kty: "RSA", kid: keyId, n: jwk.n, e: "AQAB" }],
		});
	});
});

const appRequire = createRequire(require.resolve("../../src/frontend/package.json"));
const { Delegation, DelegationChain, DelegationIdentity, ECDSAKeyIdentity } =
	appRequire("@icp-sdk/core/identity");
const { HttpAgent, Actor: HttpActor } = appRequire("@icp-sdk/core/agent");

async function signIn(overrides: Record<string, unknown> = {}) {
	const key = await ECDSAKeyIdentity.generate();
	actor.setPrincipal(key.getPrincipal());
	const request = await actor.startTelegramSignIn();
	const proof = token(request, overrides);
	const pubkey = key.getPublicKey().toDer();
	const grant = await actor.completeTelegramSignIn(proof, pubkey);
	expect(grant.target.toText()).toBe(canisterId.toText());
	const signature = await actor.getTelegramSignInSignature();
	const delegation = new Delegation(pubkey, grant.expiration, [grant.target]);
	const chain = DelegationChain.fromDelegations([{ delegation, signature }], grant.publicKey);
	const identity = DelegationIdentity.fromDelegation(
		await ECDSAKeyIdentity.fromKeyPair(structuredClone(key.getKeyPair())),
		DelegationChain.fromJSON(JSON.stringify(chain.toJSON())),
	);
	return { identity, grant };
}

describe("Telegram sign-in", () => {
	it("relays both browser approval methods only to the device that started sign-in", async () => {
		const device = await ECDSAKeyIdentity.generate();
		const deviceKey = device.getPublicKey().toDer();
		const iiCode = "0123456789ab";
		const telegramCode = "fedcba987654";
		await expect(actor.approveBrowserSignIn(deviceKey, "invalid", "test chain")).rejects.toThrow(/Invalid sign-in approval/);
		await completeWithKeys(token(await actor.startTelegramLink()));
		const { identity } = await signIn();
		actor.setPrincipal(owner);
		await actor.approveBrowserSignIn(deviceKey, iiCode, "Internet Identity delegation");
		actor.setPrincipal(identity.getPrincipal());
		await actor.approveBrowserSignIn(deviceKey, telegramCode, "Telegram delegation");
		await expect(actor.readBrowserSignIn(telegramCode)).resolves.toEqual([]);
		actor.setPrincipal(anonymous);
		await expect(actor.readBrowserSignIn(iiCode)).resolves.toEqual([]);
		await expect(actor.approveBrowserSignIn(deviceKey, iiCode, "anonymous")).rejects.toThrow(/Sign in before approving/);
		actor.setPrincipal(device.getPrincipal());
		const [ii] = await actor.readBrowserSignIn(iiCode);
		const [telegram] = await actor.readBrowserSignIn(telegramCode);
		expect(ii?.memberId.toText()).toBe(owner.toText());
		expect(ii?.telegram).toBe(false);
		expect(telegram?.memberId.toText()).toBe(owner.toText());
		expect(telegram?.telegram).toBe(true);
		await pic.advanceTime(301_000);
		await pic.tick();
		await expect(actor.readBrowserSignIn(telegramCode)).resolves.toEqual([]);
	});

	// Public Telegram-signed test vector from https://docs.telegram-mini-apps.com/platform/init-data
	const launch = new URLSearchParams("user=%7B%22id%22%3A279058397%2C%22first_name%22%3A%22Vladislav%20%2B%20-%20%3F%20%5C%2F%22%2C%22last_name%22%3A%22Kibenko%22%2C%22username%22%3A%22vdkfrost%22%2C%22language_code%22%3A%22ru%22%2C%22is_premium%22%3Atrue%2C%22allows_write_to_pm%22%3Atrue%2C%22photo_url%22%3A%22https%3A%5C%2F%5C%2Ft.me%5C%2Fi%5C%2Fuserpic%5C%2F320%5C%2F4FPEE4tmP3ATHa57u6MqTDih13LTOiMoKoLDRG4PnSA.svg%22%7D&chat_instance=8134722200314281151&chat_type=private&auth_date=1733584787&signature=zL-ucjNyREiHDE8aihFwpfR9aggP2xiAo3NSpfe-p7IbCisNlDKlo7Kb6G4D0Ao2mBrSgEk4maLSdv6MLIlADQ");
	const fields = Array.from(launch.entries());
	const issued = Number(launch.get("auth_date")) * 1000;
	const profile = { id: 279058397, sub: "1234123412341234123" };

	it("uses a browser-synced numeric Telegram ID to open the same member in the Mini App", async () => {
		await pic.setTime(issued + 1_000);
		await pic.tick();
		const key = await ECDSAKeyIdentity.generate();
		const pubkey = key.getPublicKey().toDer();
		const mini = (values = fields) => actor.completeTelegramMiniAppSignIn(values, pubkey);
		// A valid launch for another bot must not authorize this device.
		await completeWithKeys(token(await actor.startTelegramLink(), profile));
		actor.setPrincipal(key.getPrincipal());
		await actor.startTelegramSignIn();
		await expect(mini()).resolves.toEqual([]);
		actor.setPrincipal(owner);
		await actor.setTelegramLinkConfig(["7342037359"]);
		const linked = await completeWithKeys(token(await actor.startTelegramLink(), profile));
		expect(linked.id.toText()).toBe(owner.toText());
		actor.setPrincipal(key.getPrincipal());
		const direct = (values = fields) => actor.signInWithTelegramMiniApp(values, pubkey);
		await expect(direct([...fields, ["user", "{}"]])).resolves.toEqual({ reopen: null });
		await expect(direct([...fields, ["extra", "changed"]])).resolves.toEqual({ reopen: null });
		const result = await direct();
		expect("signedIn" in result && result.signedIn.memberId.toText()).toBe(owner.toText());
		expect((await actor.getTelegramSignInSignature()).length).toBeGreaterThan(0);
		const signedProfile = JSON.parse(launch.get("user")!);
		const [synced] = await actor.getUser(owner);
		expect(synced?.displayName).toBe(`${signedProfile.first_name} ${signedProfile.last_name}`);
		expect(synced?.username).toBe(signedProfile.username);
		expect(synced?.avatarUrl).toEqual([signedProfile.photo_url]);
		const retry = await direct();
		expect("signedIn" in retry && retry.signedIn.memberId.toText()).toBe(owner.toText());

		const second = await ECDSAKeyIdentity.generate();
		actor.setPrincipal(second.getPrincipal());
		const request = await actor.startTelegramSignIn();
		const secondKey = second.getPublicKey().toDer();
		await expect(actor.signInWithTelegramMiniApp([...fields].reverse(), secondKey)).resolves.toEqual({ reopen: null });
		await expect(actor.completeTelegramMiniAppSignIn([...fields].reverse(), secondKey)).resolves.toEqual([]);
		await actor.recoverLegacyTelegramAccount(token(request, profile));
		const fallbackRequest = await actor.startTelegramSignIn();
		const fallback = await actor.completeTelegramSignIn(token(fallbackRequest, profile), secondKey);
		expect(fallback.memberId.toText()).toBe(owner.toText());
		actor.setPrincipal(owner);
		expect(await actor.listUsersWithRoles()).toHaveLength(2);
	});

	it("registers a separate member for an unlinked Telegram ID and reuses it after OpenID verification", async () => {
		// Use an isolated replica so the published proof starts fresh.
		const original = { pic, actor, canisterId };
		const isolated = await PocketIc.create(process.env.POCKET_IC_URL ?? "", {
			application: [{ state: { type: SubnetStateType.New } }],
		});
		try {
			pic = isolated;
			await pic.setTime(issued + 1_000);
			const fixture = await pic.setupCanister<_SERVICE>({
				idlFactory,
				wasm: process.env.BACKEND_WASM ?? "",
			});
			actor = fixture.actor;
			canisterId = fixture.canisterId;
			actor.setPrincipal(owner);
			await actor._initialize_access_control();
			await actor.bootstrapOwner();
			await actor.setTelegramLinkConfig(["7342037359"]);
			await completeWithKeys(token(await actor.startTelegramLink(), { sub: "1234" }));
			const device = await ECDSAKeyIdentity.generate();
			const second = await ECDSAKeyIdentity.generate();
			const deviceKey = device.getPublicKey().toDer();
			const secondKey = second.getPublicKey().toDer();
			actor.setPrincipal(second.getPrincipal());
			await expect(actor.signInWithTelegramMiniApp(fields, deviceKey)).rejects.toThrow(/Sign-in key does not match/);
			const a = pic.createActor<_SERVICE>(idlFactory, canisterId);
			const b = pic.createActor<_SERVICE>(idlFactory, canisterId);
			a.setPrincipal(device.getPrincipal());
			b.setPrincipal(second.getPrincipal());
			await expect(a.prepareTelegramMiniAppLaunch(fields, deviceKey)).resolves.toBe(true);
			await expect(b.prepareTelegramMiniAppLaunch(fields, secondKey)).resolves.toBe(false);
			actor.setPrincipal(owner);
			expect(await actor.listUsersWithRoles()).toHaveLength(1);
			// The user can browse beyond the five-minute launch window and
			// still sign in without reopening Telegram.
			await pic.advanceTime(1_800_000);
			await pic.tick();
			actor.setPrincipal(second.getPrincipal());
			const results = await Promise.all([
				a.signInWithTelegramMiniApp(fields, deviceKey),
				b.signInWithTelegramMiniApp(fields, secondKey),
			]);
			const grants = results.flatMap((result) => "signedIn" in result ? [result.signedIn] : []);
			expect(grants).toHaveLength(1);
			expect(results).toContainEqual({ reopen: null });
			const id = grants[0]!.memberId;
			const [user] = await actor.getUser(id);
			expect(user?.username).toBe("vdkfrost");
			expect(user?.avatarUrl).toEqual([JSON.parse(launch.get("user")!).photo_url]);
			expect(user?.displayName).toMatch(/Vladislav.*Kibenko/);
			expect(user?.role).toEqual([]);

			// A signed browser proof without the numeric ID must never guess
			// whether it belongs to the account that was created in the Mini App.
			const request = await actor.startTelegramSignIn();
			await expect(actor.completeTelegramSignIn(token(request, { sub: profile.sub, id: undefined }), secondKey))
				.rejects.toThrow(/share your profile/);
			const fallback = await actor.completeTelegramSignIn(token(request, profile), secondKey);
			expect(fallback.memberId.toText()).toBe(id.toText());
			const next = await signIn(profile);
			expect(next.grant.memberId.toText()).toBe(id.toText());
			actor.setPrincipal(owner);
			expect(await actor.listUsersWithRoles()).toHaveLength(2);
			expect(await actor.getMyRole()).toEqual([{ admin: null }]);
		} finally {
			({ pic, actor, canisterId } = original);
			await isolated.tearDown();
		}
	});

	it.each(["profile pairing", "browser sync"])("links a Mini App registration to an Internet Identity member via %s", async (path) => {
		// Use a local Telegram signing fixture so the launch can include the
		// unpredictable server-generated start parameter. The release Wasm
		// always retains Telegram's production public key.
		const signing = generateKeyPairSync("ed25519");
		const testKey = signing.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
		const telegramKey = Buffer.from("e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d", "hex");
		const wasm = await readFile(process.env.BACKEND_WASM!);
		const offset = wasm.indexOf(telegramKey);
		expect(offset).toBeGreaterThan(0);
		expect(wasm.lastIndexOf(telegramKey)).toBe(offset);
		testKey.copy(wasm, offset);
		const original = { pic, actor, canisterId };
		const isolated = await PocketIc.create(process.env.POCKET_IC_URL ?? "", {
			application: [{ state: { type: SubnetStateType.New } }],
		});
		try {
			pic = isolated;
			const fixture = await pic.setupCanister<_SERVICE>({ idlFactory, wasm: Uint8Array.from(wasm) });
			actor = fixture.actor;
			canisterId = fixture.canisterId;
			actor.setPrincipal(owner);
			await actor._initialize_access_control();
			await actor.bootstrapOwner();
			await actor.setTelegramLinkConfig([clientId]);
			await completeWithKeys(token(await actor.startTelegramLink()));

			const makeLaunch = (now: number, start?: string): [string, string][] => {
				const data: [string, string][] = [
					["auth_date", String(Math.floor(now / 1000))],
					["user", JSON.stringify({ id: 279058397, username: "legacy_player" })],
				];
				if (start) data.splice(1, 0, ["start_param", start]);
				const message = clientId + ":WebAppData\n" + data.map(([k, v]) => k + "=" + v).join("\n");
				return [...data, ["signature", sign(null, Buffer.from(message), signing.privateKey).toString("base64url")]];
			};
			const device = await ECDSAKeyIdentity.generate();
			actor.setPrincipal(device.getPrincipal());
			const temporary = await actor.signInWithTelegramMiniApp(makeLaunch(await pic.getTime()), device.getPublicKey().toDer());
			if (!("signedIn" in temporary)) throw new Error("Expected direct registration");
			const temporaryId = temporary.signedIn.memberId;
			expect(temporaryId.toText()).not.toBe(owner.toText());

			actor.setPrincipal(owner);
			if (path === "browser sync") {
				const request = await nextRequest();
				const saved = await actor.completeTelegramLink(token(request, {
					id: "00279058397", sub: "7654321", preferred_username: "legacy_player",
				}));
				expect(saved.id.toText()).toBe(owner.toText());
			} else {
				const request = await actor.startTelegramMiniAppLink();
				await expect(actor.confirmTelegramMiniAppLink(request)).rejects.toThrow(/inside Telegram first/);
				const pairing = makeLaunch(await pic.getTime(), request);
				actor.setPrincipal(anonymous);
				await expect(actor.submitTelegramMiniAppLink([...pairing, ["start_param", "forged"]])).resolves.toBe(false);
				await expect(actor.submitTelegramMiniAppLink(pairing)).resolves.toBe(true);
				await expect(actor.getTelegramMiniAppLink(request)).resolves.toEqual([]);
				actor.setPrincipal(owner);
				expect((await actor.getTelegramMiniAppLink(request))[0]?.username).toBe("legacy_player");
				expect((await actor.confirmTelegramMiniAppLink(request)).id.toText()).toBe(owner.toText());
				await expect(actor.confirmTelegramMiniAppLink(request)).rejects.toThrow(/expired/);
				actor.setPrincipal(device.getPrincipal());
				await expect(actor.signInWithTelegramMiniApp(pairing, device.getPublicKey().toDer())).resolves.toEqual({ reopen: null });
			}
			actor.setPrincipal(temporaryId);
			expect(await actor.getCallerProfile()).toEqual([]);
			expect(await actor.getMyRole()).toEqual([]);
			actor.setPrincipal(device.getPrincipal());
			await pic.advanceTime(1000);
			await pic.tick();
			const recovered = await actor.signInWithTelegramMiniApp(makeLaunch(await pic.getTime()), device.getPublicKey().toDer());
			expect("signedIn" in recovered && recovered.signedIn.memberId.toText()).toBe(owner.toText());
			const [synced] = await actor.getUser(owner);
			expect(synced?.username).toBe("legacy_player");
			expect((await actor.getUser(temporaryId))[0]?.username).toBe("");
			expect(synced?.displayName).toBe("");
			expect(synced?.avatarUrl).toEqual([avatarUrl]);
			const previousLaunch = makeLaunch(await pic.getTime());
			actor.setPrincipal(owner);
			await actor.unlinkTelegram();
			actor.setPrincipal(device.getPrincipal());
			await expect(actor.signInWithTelegramMiniApp(previousLaunch, device.getPublicKey().toDer())).resolves.toEqual({ reopen: null });
		} finally {
			({ pic, actor, canisterId } = original);
			await isolated.tearDown();
		}
	});

	it("rejects an expired signed launch even for a known Telegram user", async () => {
		await pic.setTime(Math.max(await pic.getTime() + 1000, issued + 1_800_000));
		await pic.tick();
		await actor.setTelegramLinkConfig(["7342037359"]);
		await completeWithKeys(token(await actor.startTelegramLink(), profile));
		const key = await ECDSAKeyIdentity.generate();
		actor.setPrincipal(key.getPrincipal());
		await actor.startTelegramSignIn();
		await expect(actor.completeTelegramMiniAppSignIn(fields, key.getPublicKey().toDer())).resolves.toEqual([]);
		await expect(actor.signInWithTelegramMiniApp(fields, key.getPublicKey().toDer())).resolves.toEqual({ reopen: null });
	});

	it("signs in before any profile linking and preserves the new member across upgrades", async () => {
		const key = await ECDSAKeyIdentity.generate();
		actor.setPrincipal(key.getPrincipal());
		const request = await actor.startTelegramSignIn();
		const grant = await completeWithOutcall<SignIn>("completeTelegramSignIn", key.getPrincipal(), [
			token(request), key.getPublicKey().toDer(),
		]);
		expect((await actor.getTelegramSignInSignature()).length).toBeGreaterThan(0);
		await pic.advanceTime(600_000);
		await pic.tick(10);
		await pic.upgradeCanister({
			canisterId, wasm: process.env.BACKEND_WASM!,
			upgradeModeOptions: { skip_pre_upgrade: [], wasm_memory_persistence: [{ keep: null }] },
		});
		const next = await signIn();
		expect(next.grant.memberId.toText()).toBe(grant.memberId.toText());
		actor.setPrincipal(owner);
		expect(await actor.listUsersWithRoles()).toHaveLength(3);
	});

	it("registers one member when two devices finish first sign-in together", async () => {
		await completeWithKeys(token(await actor.startTelegramLink()));
		const devices = await Promise.all([0, 1].map(async () => {
			const device = pic.createActor<_SERVICE>(idlFactory, canisterId);
			const key = await ECDSAKeyIdentity.generate();
			device.setPrincipal(key.getPrincipal());
			const request = await device.startTelegramSignIn();
			return { device, request, key };
		}));
		const grants = await Promise.all(devices.map(({ device, request, key }) =>
			device.completeTelegramSignIn(
				token(request, { sub: "7654321", id: 7654321, preferred_username: undefined }),
				key.getPublicKey().toDer(),
			),
		));
		expect(grants[0]!.memberId.toText()).toBe(grants[1]!.memberId.toText());
		expect(await actor.listUsersWithRoles()).toHaveLength(3);
		expect((await actor.getUser(grants[0]!.memberId))[0]?.username).toBe("");
	});

	it("revokes the old signer when replacing a link, even after linking it again", async () => {
		await completeWithKeys(token(await actor.startTelegramLink()));
		const first = await signIn();
		actor.setPrincipal(first.identity.getPrincipal());
		await expect(actor.unlinkTelegram()).rejects.toThrow();
		await actor.createPlayer({ name: "First player", skillLevel: 2n });
		const cup = await actor.createTournament({
			title: "Linked admin cup", venue: "Club", description: "",
			startsAt: 1_800_000_000_000_000_000n, capacity: 10n,
			format: { singles: null }, status: { upcoming: null },
		});
		await actor.completeTelegramLink(token(await nextRequest(), {
			sub: "555777", id: 555777, preferred_username: "Second_Handle",
		}));
		actor.setPrincipal(first.identity.getPrincipal());
		expect(await actor.getMyRole()).toEqual([]);
		expect(await actor.deleteTournament(cup.id)).toEqual({ err: { notAuthorized: null } });
		await expect(actor.saveCallerProfile({ displayName: "No access", username: "" })).rejects.toThrow(/Unauthorized/);
		await actor.completeTelegramLink(token(await nextRequest()));
		const fresh = await signIn();
		expect(fresh.grant.memberId.toText()).toBe(owner.toText());
		expect(fresh.identity.getPrincipal().toText()).not.toBe(first.identity.getPrincipal().toText());
		actor.setPrincipal(first.identity.getPrincipal());
		expect(await actor.getCallerProfile()).toEqual([]);
		actor.setPrincipal(fresh.identity.getPrincipal());
		expect(await actor.getMyRole()).toEqual([{ admin: null }]);
		expect(await actor.listUsersWithRoles()).toHaveLength(2);
	});

	it("authorizes real signed profile and admin requests as the linked member, until unlink", async () => {
		await pic.resetCertifiedTime();
		await completeWithKeys(token(await actor.startTelegramLink()));
		const { identity, grant } = await signIn({ preferred_username: "changed_name" });
		expect(grant.memberId.toText()).toBe(owner.toText());
		expect(identity.getPrincipal().toText()).not.toBe(owner.toText());
		const port = await pic.makeLive();
		try {
			const agent = await HttpAgent.create({
				host: "http://127.0.0.1:" + port, identity, shouldFetchRootKey: true,
			});
			const signed = HttpActor.createActor(idlFactory, { agent, canisterId });
			expect((await signed.getCallerProfile())[0].id.toText()).toBe(owner.toText());
			expect(await signed.getMyRole()).toEqual([{ admin: null }]);
			expect(await signed.listUsersWithRoles()).toHaveLength(2);
			expect((await signed.getCallerTelegramLink())[0].subject).toBe("123456789");
			await signed.saveCallerProfile({ username: "same_member", displayName: "Shared" });
			await signed.grantAdminRole(member);
			actor.setPrincipal(owner);
			expect((await actor.getCallerProfile())[0]?.username).toBe("same_member");
			expect((await actor.listUsersWithRoles()).every(user => user.role.length)).toBe(true);
			await actor.unlinkTelegram();
			expect(await signed.getCallerProfile()).toEqual([]);
			expect(await signed.getMyRole()).toEqual([]);
			await expect(signed.listUsersWithRoles()).rejects.toThrow(/Only admins/);
		} finally {
			await pic.stopLive();
		}
	}, 30000);

	it("creates one regular member across devices, preserves profile edits and never matches by username", async () => {
		await completeWithKeys(token(await actor.startTelegramLink()));
		const otherTelegram = { sub: "456789", id: 456789 };
		const first = await signIn({ ...otherTelegram, preferred_username: "other_member" });
		const id = first.identity.getPrincipal();
		expect(id.toText()).toEqual(first.grant.memberId.toText());
		expect(id.toText()).not.toEqual(member.toText());
		actor.setPrincipal(id);
		expect(await actor.getMyRole()).toEqual([]);
		expect((await actor.getCallerProfile())[0]).toMatchObject({ username: "", avatarUrl: [avatarUrl] });
		await actor.saveCallerProfile({ displayName: "My name", username: "my_handle" });
		await expect(actor.unlinkTelegram()).rejects.toThrow(/cannot be unlinked/);
		await expect(actor.startTelegramLink()).rejects.toThrow(/cannot be unlinked/);
		await expect(actor.listUsersWithRoles()).rejects.toThrow(/Only admins/);
		actor.setPrincipal(owner);
		expect(await actor.listUsersWithRoles()).toHaveLength(3);
		await actor.grantAdminRole(id);
		const second = await signIn({ ...otherTelegram, preferred_username: undefined });
		expect(second.identity.getPrincipal().toText()).toBe(id.toText());
		actor.setPrincipal(id);
		expect(await actor.getMyRole()).toEqual([{ admin: null }]);
		expect(await actor.listUsersWithRoles()).toHaveLength(3);
		expect((await actor.getCallerProfile())[0]).toMatchObject({ displayName: "My name", username: "my_handle" });
		actor.setPrincipal(member);
		await expect(actor.completeTelegramLink(token(await actor.startTelegramLink(), otherTelegram))).rejects.toThrow(/already linked/);
	});

	it("rejects invalid proofs, wrong keys, cross-purpose tokens and replay", async () => {
		const linked = token(await actor.startTelegramLink());
		await completeWithKeys(linked);
		const key = await ECDSAKeyIdentity.generate();
		const pubkey = key.getPublicKey().toDer();
		actor.setPrincipal(anonymous);
		await expect(actor.startTelegramSignIn()).rejects.toThrow(/key is required/);
		actor.setPrincipal(key.getPrincipal());
		const req = await actor.startTelegramSignIn();
		const proof = token(req, { sub: "998877", id: 998877, preferred_username: "Fresh_Handle" });
		await expect(actor.completeTelegramSignIn(proof, new Uint8Array([1]))).rejects.toThrow(/does not match/);
		await expect(actor.completeTelegramSignIn(linked, pubkey)).rejects.toThrow(/did not match/);
		await expect(actor.completeTelegramSignIn(token(req, { aud: "555" }), pubkey)).rejects.toThrow();
		const grant = await actor.completeTelegramSignIn(proof, pubkey);
		await expect(actor.completeTelegramSignIn(proof, pubkey)).rejects.toThrow(/Start Telegram sign-in/);
		actor.setPrincipal(owner);
		expect((await actor.getUser(grant.memberId))[0]?.username).toBe("fresh_handle");
		await expect(actor.getTelegramSignInSignature()).rejects.toThrow(/No pending/);
		await pic.advanceTime(121000);
		await pic.tick();
		actor.setPrincipal(key.getPrincipal());
		await expect(actor.getTelegramSignInSignature()).rejects.toThrow(/expired/);
	});
});
