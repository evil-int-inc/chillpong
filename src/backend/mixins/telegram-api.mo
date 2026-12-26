import Char "mo:core/Char";
import Blob "mo:core/Blob";
import Iter "mo:core/Iter";
import Map "mo:core/Map";
import Nat "mo:core/Nat";
import Principal "mo:core/Principal";
import Runtime "mo:core/Runtime";
import Text "mo:core/Text";
import Time "mo:core/Time";
import AccessControl "mo:caffeineai-authorization/access-control";
import { ic } "mo:ic";
import IC "mo:ic/Types";
import Calls "mo:ic/Call";
import CanisterSigs "mo:ic-certification/CanisterSigs";
import Common "../types/common";
import Users "../types/users";
import Telegram "../types/telegram";
import RolesLib "../lib/roles";
import UsersLib "../lib/users";
import Verifier "../lib/telegram-verifier";
import MiniApp "../lib/telegram-mini-app";
import Sessions "../lib/telegram-sessions";

mixin (
  accessControlState : AccessControl.AccessControlState,
  users : Map.Map<Common.UserId, Users.User>,
  usernames : Map.Map<Text, Common.UserId>,
  owner : Common.OwnerState,
  telegramConfig : Telegram.ConfigState,
  telegramLinks : Map.Map<Common.UserId, Telegram.Link>,
  telegramOwners : Map.Map<Text, Common.UserId>,
  telegramChallenges : Map.Map<Common.UserId, Telegram.Challenge>,
  telegramCache : Telegram.CacheState,
  telegramSignInSeeds : Map.Map<Principal, Blob>,
  telegramAliases : Map.Map<Principal, Principal>,
  telegramMiniAppUsers : Map.Map<Text, Text>,
  telegramLaunches : Map.Map<Blob, Telegram.LaunchUse>,
  resolveMember : Principal -> Principal,
  target : Principal,
) {
  transient let sessions = Sessions.Sessions(target);
  transient let signIns = Map.empty<Principal, Telegram.Challenge>();
  type PendingMiniAppLink = {
    member : Principal;
    botId : Text;
    expiresAt : Int;
    previous : ?Telegram.Link;
    candidate : ?Telegram.MiniAppLink;
  };
  transient let miniAppLinks = Map.empty<Text, PendingMiniAppLink>();
  transient var nextKeyFetch : Int = 0;

  func miniAppSubject(userId : Text) : Text {
    // OpenID subjects are decimal strings, so this namespace cannot collide.
    "mini-app:" # userId;
  };

  // OpenID is the only proof that contains both identifiers. Associate the
  // numeric ID with a verified subject, promoting Mini App accounts in place.
  func rememberTelegramUser(verified : Verifier.Claims) {
    let ?userId = verified.userId else {
      if (not telegramOwners.containsKey(verified.subject) and telegramOwners.keys().any(func subject = subject.startsWith(#text "mini-app:"))) {
        Runtime.trap("Allow Telegram to share your profile before continuing.");
      };
      return;
    };
    switch (telegramMiniAppUsers.get(userId)) {
      case (?subject) {
        if (subject == verified.subject) { return };
        if (subject != miniAppSubject(userId)) {
          Runtime.trap("This Telegram account is already linked to another member");
        };
        if (telegramOwners.containsKey(verified.subject)) {
          releaseMiniAppRegistration(userId);
          telegramMiniAppUsers.add(userId, verified.subject);
          return;
        };
        let member = telegramOwners.get(subject) ?? Runtime.trap("Telegram link unavailable");
        let link = telegramLinks.get(member) ?? Runtime.trap("Telegram link unavailable");
        if (link.subject != subject) { Runtime.trap("Telegram link unavailable") };
        telegramOwners.remove(subject);
        telegramOwners.add(verified.subject, member);
        telegramLinks.add(member, { link with subject = verified.subject });
        telegramMiniAppUsers.add(userId, verified.subject);
      };
      case null {
        if (telegramMiniAppUsers.values().any(func subject = subject == verified.subject)) {
          Runtime.trap("This Telegram account is already linked to another member");
        };
        telegramMiniAppUsers.add(userId, verified.subject);
      };
    };
  };

  func requireTelegramMember(caller : Principal) {
    if (caller.isAnonymous() or accessControlState.userRoles.get(caller) == null) {
      Runtime.trap("Unauthorized: Sign in to link Telegram");
    };
    if (telegramAliases.containsKey(caller)) { Runtime.trap("Use Internet Identity to manage your Telegram link.") };
    switch (telegramSignInSeeds.get(caller)) {
      case (?seed) {
        if (Sessions.memberId(target, seed) == caller) {
          Runtime.trap("Telegram is your sign-in method and cannot be unlinked or replaced.");
        };
      };
      case null {};
    };
  };

  // A verified legacy claim can reclaim the numeric ID from an account
  // created during this transition. Keep that member's record and any
  // player associations. Its old sessions never inherit the recovered role.
  func releaseMiniAppRegistration(userId : Text) {
    let subject = miniAppSubject(userId);
    let member = telegramOwners.get(subject) ?? Runtime.trap("Telegram link unavailable");
    let seed = telegramSignInSeeds.get(member) ?? Runtime.trap("Telegram link unavailable");
    if (Sessions.memberId(target, seed) != member) {
      Runtime.trap("This Telegram account is already linked to another member");
    };
    if (RolesLib.effectiveRole(accessControlState, users, owner, member) == ?#admin) {
      Runtime.trap("An administrator must resolve this Telegram account");
    };
    let link = telegramLinks.get(member) ?? Runtime.trap("Telegram link unavailable");
    if (link.subject != subject) { Runtime.trap("Telegram link unavailable") };
    revokeTelegramAccess(member);
    telegramOwners.remove(subject);
    telegramLinks.remove(member);
    // Release the imported handle so it can follow the verified account.
    // Keep any independently chosen username and the rest of the profile.
    switch (users.get(member)) {
      case (?profile) {
        if (profile.username != "" and profile.username == link.username) {
          if (usernames.get(profile.username) == ?member) { usernames.remove(profile.username) };
          users.add(member, { profile with username = "" });
        };
      };
      case null {};
    };
    // The canister signature for a Telegram-only member normally resolves
    // to that same principal. Explicitly revoke the old session principal.
    telegramAliases.add(member, Principal.anonymous());
  };

  // Rotate the signer on unlink, even if the same account is linked again.
  func revokeTelegramAccess(member : Principal) {
    switch (telegramLinks.get(member)) {
      case (?link) {
        for ((userId, subject) in telegramMiniAppUsers.entries().toArray().values()) {
          if (subject == link.subject) { telegramMiniAppUsers.remove(userId) };
        };
      };
      case null {};
    };
    switch (telegramSignInSeeds.take(member)) {
      case (?seed) { telegramAliases.remove(Sessions.memberId(target, seed)) };
      case null {};
    };
  };

  public query func getTelegramLinkConfig() : async Telegram.Config {
    { clientId = telegramConfig.clientId };
  };

  // A Login client ID is public. Bot tokens and client secrets must never be
  // stored on-chain; the popup flow supplies a publicly verifiable ID token.
  public shared ({ caller }) func setTelegramLinkConfig(clientId : ?Text) : async () {
    RolesLib.requireAdmin(accessControlState, resolveMember(caller));
    let normalized = switch (clientId) {
      case null { null };
      case (?value) {
        let trimmed = value.trim(#predicate(Char.isWhitespace));
        if (trimmed == "") { null } else {
          if (trimmed.size() > 16) { Runtime.trap("Invalid Telegram Login client ID") };
          for (c in trimmed.chars()) {
            if (c < '0' or c > '9') { Runtime.trap("Invalid Telegram Login client ID") };
          };
          // The SDK consumes a JavaScript number, so reject IDs it cannot
          // represent precisely and use the canonical nonzero decimal form.
          let parsed = switch (Nat.fromText(trimmed)) { case (?value) { value }; case null { Runtime.trap("Invalid Telegram Login client ID") } };
          if (parsed == 0 or parsed > 9_007_199_254_740_991) { Runtime.trap("Invalid Telegram Login client ID") };
          ?parsed.toText();
        };
      };
    };
    // Account IDs are Telegram-wide. Keep proven associations when the bot
    // changes, while checking every new proof against the configured bot.
    telegramConfig.clientId := normalized;
    telegramChallenges.clear();
    miniAppLinks.clear();
    signIns.clear();
    nextKeyFetch := 0;
    telegramCache.keys := null;
  };

  public query ({ caller }) func getCallerTelegramLink() : async ?Telegram.Link {
    if (caller.isAnonymous()) { return null };
    telegramLinks.get(resolveMember(caller));
  };

  public shared ({ caller }) func startTelegramLink() : async Telegram.LinkRequest {
    requireTelegramMember(caller);
    await* startChallenge(caller, telegramChallenges);
  };

  public shared ({ caller }) func startTelegramMiniAppLink() : async Text {
    requireTelegramMember(caller);
    let botId = telegramConfig.clientId ?? Runtime.trap("Telegram linking is not configured yet");
    let random = await ic.raw_rand();
    requireTelegramMember(caller);
    if (telegramConfig.clientId != ?botId) { Runtime.trap("Telegram configuration changed. Try linking again.") };
    let now = Time.now();
    for ((key, request) in miniAppLinks.entries().toArray().values()) {
      if (request.expiresAt <= now or request.member == caller) { miniAppLinks.remove(key) };
    };
    if (miniAppLinks.size() >= 500) { Runtime.trap("Wait a few seconds before trying Telegram again") };
    let key = "cp_link_" # Verifier.base64UrlEncode(random);
    miniAppLinks.add(key, {
      member = caller;
      botId;
      expiresAt = now + Verifier.challengeLifetime;
      previous = telegramLinks.get(caller);
      candidate = null;
    });
    key;
  };

  public shared func submitTelegramMiniAppLink(fields : [(Text, Text)]) : async Bool {
    let ?botId = telegramConfig.clientId else return false;
    let now = Time.now();
    let ?launch = MiniApp.verify(fields, botId, now, Verifier.challengeLifetime) else return false;
    let ?key = launch.startParam else return false;
    let ?request = miniAppLinks.get(key) else return false;
    if (request.botId != botId or request.expiresAt <= now) { return false };
    let candidate = { userId = launch.profile.id; username = launch.profile.username };
    // Once submitted, the browser approves this exact Telegram identity.
    if (request.candidate != null) { return request.candidate == ?candidate };
    miniAppLinks.add(key, { request with candidate = ?candidate });
    true;
  };

  public query ({ caller }) func getTelegramMiniAppLink(key : Text) : async ?Telegram.MiniAppLink {
    let ?request = miniAppLinks.get(key) else return null;
    if (request.member != caller or request.expiresAt <= Time.now()) { return null };
    request.candidate;
  };

  public shared ({ caller }) func confirmTelegramMiniAppLink(key : Text) : async Users.User {
    requireTelegramMember(caller);
    let seed = await ic.raw_rand();
    requireTelegramMember(caller);
    let request = miniAppLinks.get(key) ?? Runtime.trap("This Telegram link expired. Open Telegram again from your profile.");
    if (request.member != caller or request.expiresAt <= Time.now() or ?request.botId != telegramConfig.clientId or request.previous != telegramLinks.get(caller)) {
      Runtime.trap("This Telegram link expired. Open Telegram again from your profile.");
    };
    let candidate = request.candidate ?? Runtime.trap("Confirm the link inside Telegram first");
    let mapped = telegramMiniAppUsers.get(candidate.userId);
    let existing = telegramLinks.get(caller);
    switch (mapped) {
      case (?subject) {
        if (telegramOwners.get(subject) != ?caller) {
          if (subject != miniAppSubject(candidate.userId)) {
            Runtime.trap("This Telegram account is already linked to another member");
          };
          releaseMiniAppRegistration(candidate.userId);
        };
      };
      case null {};
    };
    let subject = switch (existing) {
      case (?link) {
        if (mapped == ?link.subject) {
          link.subject;
        } else {
          revokeTelegramAccess(caller);
          telegramOwners.remove(link.subject);
          miniAppSubject(candidate.userId);
        };
      };
      case null { miniAppSubject(candidate.userId) };
    };
    let role = RolesLib.effectiveRole(accessControlState, users, owner, caller);
    let profile = users.get(caller) ?? UsersLib.createUser(users, usernames, caller, {
      displayName = ""; username = ""; bio = null;
    }, role);
    let handle = UsersLib.getByUsername(usernames, users, candidate.username);
    let collides = switch (handle) {
      case (?other) { other.id != caller };
      case null { false };
    };
    let saved = if (candidate.username == "" or collides) {
      { profile with role };
    } else {
      UsersLib.setVerifiedTelegramUsername(users, usernames, caller, ?candidate.username, profile.avatarUrl, role);
    };
    telegramOwners.add(subject, caller);
    telegramMiniAppUsers.add(candidate.userId, subject);
    telegramLinks.add(caller, { subject; username = candidate.username; linkedAt = Time.now() });
    ignore ensureSigner(caller, seed);
    miniAppLinks.remove(key);
    saved;
  };

  public shared ({ caller }) func startTelegramSignIn() : async Telegram.LinkRequest {
    // The browser signs this request with a fresh device key. It has no
    // permissions and is never registered by the access-control package.
    if (not caller.isSelfAuthenticating()) { Runtime.trap("A sign-in key is required") };
    await* startChallenge(caller, signIns);
  };

  func startChallenge(caller : Principal, challenges : Map.Map<Principal, Telegram.Challenge>) : async* Telegram.LinkRequest {
    let clientId = telegramConfig.clientId ?? Runtime.trap("Telegram linking is not configured yet");
    let now = Time.now();
    switch (challenges.get(caller)) {
      case (?challenge) {
        if (now - challenge.createdAt < 5_000_000_000) { Runtime.trap("Wait a few seconds before trying Telegram again") };
      };
      case null {};
    };
    // The nonce is generated by the IC, bound to this principal, short-lived,
    // and consumed exactly once after verification. It is never client chosen.
    for ((principal, value) in challenges.entries().toArray().values()) {
      if (value.expiresAt <= now) { challenges.remove(principal) };
    };
    if (challenges.size() >= 500) { Runtime.trap("Wait a few seconds before trying Telegram again") };
    let random = await ic.raw_rand();
    if (telegramConfig.clientId != ?clientId) { Runtime.trap("Telegram configuration changed. Try linking again.") };
    if (challenges.size() >= 500) { Runtime.trap("Wait a few seconds before trying Telegram again") };
    let createdAt = Time.now();
    let challenge : Telegram.Challenge = {
      clientId;
      nonce = Verifier.base64UrlEncode(random);
      createdAt;
      expiresAt = createdAt + Verifier.challengeLifetime;
    };
    challenges.add(caller, challenge);
    { clientId; nonce = challenge.nonce; expiresAt = challenge.expiresAt };
  };

  public query func telegramKeysTransform(args : { context : Blob; response : IC.HttpRequestResult }) : async IC.HttpRequestResult {
    let response = args.response;
    if (response.status != 200 or response.body.size() > Verifier.maxJwksBytes) {
      return { status = 502; headers = []; body = "Telegram verification keys unavailable" };
    };
    let ?body = response.body.decodeUtf8() else return { status = 502; headers = []; body = "Invalid Telegram verification keys" };
    switch (Verifier.canonicalKeys(body)) {
      case (#ok canonical) { { status = 200; headers = []; body = canonical.encodeUtf8() } };
      case (#err _) { { status = 502; headers = []; body = "Invalid Telegram verification keys" } };
    };
  };

  func fetchTelegramKeys() : async Text {
    let response = try {
      await Calls.httpRequest({
        url = Verifier.jwksUrl;
        method = #get;
        max_response_bytes = ?32_768;
        body = null;
        headers = [{ name = "Accept"; value = "application/json" }, { name = "Accept-Encoding"; value = "identity" }];
        transform = ?{ function = telegramKeysTransform; context = "" };
        is_replicated = ?true;
      });
    } catch (_) { Runtime.trap("Telegram verification is temporarily unavailable. Try again.") };
    if (response.status != 200) { Runtime.trap("Telegram verification is temporarily unavailable. Try again.") };
    let ?body = response.body.decodeUtf8() else Runtime.trap("Invalid Telegram verification keys");
    switch (Verifier.parseKeys(body)) { case (#ok _) {}; case (#err error) { Runtime.trap(error) } };
    telegramCache.keys := ?{ body; expiresAt = Time.now() + 3_600_000_000_000 };
    body;
  };

  func verificationKeys(kid : Text) : async [Verifier.RsaKey] {
    switch (telegramCache.keys) {
      case (?cache) {
        if (cache.expiresAt > Time.now()) {
          switch (Verifier.parseKeys(cache.body)) {
            case (#ok keys) { if (keys.any(func(key) = key.kid == kid)) { return keys } };
            case (#err _) {};
          };
          // A forged token with a changing kid must not trigger repeated paid
          // HTTPS requests. Allow rotation refreshes at most once per minute;
          // known, valid Telegram keys continue working during this interval.
          let fetchedAt = cache.expiresAt - 3_600_000_000_000;
          if (Time.now() - fetchedAt < 60_000_000_000) {
            Runtime.trap("Telegram verification key has changed. Try linking again.");
          };
        };
      };
      case null {};
    };
    // Limit cold-cache and concurrent refreshes too. Sign-in is available
    // before registration and each HTTPS outcall spends canister cycles.
    let now = Time.now();
    if (now < nextKeyFetch) { Runtime.trap("Wait a few seconds before trying Telegram again") };
    nextKeyFetch := now + 5_000_000_000;
    switch (Verifier.parseKeys(await fetchTelegramKeys())) {
      case (#ok keys) { keys };
      case (#err error) { Runtime.trap(error) };
    };
  };

  func verifyTelegram(caller : Principal, idToken : Text, purpose : { #login; #link }) : async* Verifier.Claims {
    let challenges = if (purpose == #login) { signIns } else { telegramChallenges };
    let challenge = challenges.get(caller) ?? Runtime.trap("Start Telegram linking before submitting a token");
    if (telegramConfig.clientId != ?challenge.clientId) { Runtime.trap("Telegram configuration changed. Try linking again.") };
    let token = switch (Verifier.parseToken(idToken, challenge, Time.now(), purpose)) {
      case (#ok token) { token };
      case (#err error) { Runtime.trap(error) };
    };
    let keys = await verificationKeys(token.kid);
    // The HTTPS outcall suspends this message. Recheck challenge/config and
    // time afterwards to prevent concurrent completion, expiry, or a new
    // linking request from reusing the old proof.
    if (telegramConfig.clientId != ?challenge.clientId or challenges.get(caller) != ?challenge) {
      Runtime.trap("Telegram link verification did not match. Try linking again.");
    };
    let currentToken = switch (Verifier.parseToken(idToken, challenge, Time.now(), purpose)) {
      case (#ok current) { current };
      case (#err error) { Runtime.trap(error) };
    };
    let verified = switch (Verifier.verify(currentToken, keys)) {
      case (#ok claims) { claims };
      case (#err error) { Runtime.trap(error) };
    };
    challenges.remove(caller);
    verified;
  };

  func checkDeviceKey(caller : Principal, sessionKey : Blob) {
    if (sessionKey.size() > 256 or sessionKey.size() == 0 or CanisterSigs.selfAuthenticatingPrincipal(sessionKey) != caller) {
      Runtime.trap("Sign-in key does not match the caller");
    };
  };

  public shared ({ caller }) func completeTelegramMiniAppSignIn(fields : [(Text, Text)], sessionKey : Blob) : async ?Telegram.SignIn {
    checkDeviceKey(caller, sessionKey);
    let challenge = signIns.get(caller) ?? Runtime.trap("Start Telegram sign-in first");
    if (challenge.expiresAt <= Time.now() or ?challenge.clientId != telegramConfig.clientId) { return null };
    switch (await* miniAppSignIn(caller, fields, sessionKey, false)) {
      case (#signedIn grant) { ?grant };
      case _ { null };
    };
  };

  public shared ({ caller }) func signInWithTelegramMiniApp(fields : [(Text, Text)], sessionKey : Blob) : async Telegram.MiniAppSignIn {
    checkDeviceKey(caller, sessionKey);
    await* miniAppSignIn(caller, fields, sessionKey, true);
  };

  public shared ({ caller }) func prepareTelegramMiniAppLaunch(fields : [(Text, Text)], deviceKey : Blob) : async Bool {
    checkDeviceKey(caller, deviceKey);
    let ?botId = telegramConfig.clientId else return false;
    let now = Time.now();
    let ?launch = MiniApp.verify(fields, botId, now, MiniApp.boundLifetime) else return false;
    if (MiniApp.isPairing(launch)) { return false };
    bindMiniAppLaunch(caller, launch, now) != null;
  };

  func bindMiniAppLaunch(caller : Principal, launch : MiniApp.Launch, now : Int) : ?Telegram.LaunchUse {
    switch (telegramLaunches.get(launch.digest)) {
      case (?use) {
        if (use.device == ?caller and use.expiresAt > now) { return ?use };
        return null;
      };
      case null {};
    };
    if (launch.issuedAt + Verifier.challengeLifetime <= now) { return null };
    for ((digest, use) in telegramLaunches.entries().toArray().values()) {
      if (use.expiresAt <= now) { telegramLaunches.remove(digest) };
    };
    if (telegramLaunches.size() >= 2_000) { return null };
    let use : Telegram.LaunchUse = {
      expiresAt = launch.issuedAt + MiniApp.boundLifetime;
      device = ?caller;
      grant = null;
    };
    telegramLaunches.add(launch.digest, use);
    ?use;
  };

  func miniAppSignIn(caller : Principal, fields : [(Text, Text)], sessionKey : Blob, allowRegistration : Bool) : async* Telegram.MiniAppSignIn {
    let ?botId = telegramConfig.clientId else return #unavailable;
    let ?launch = MiniApp.verify(fields, botId, Time.now(), MiniApp.boundLifetime) else return #reopen;
    if (MiniApp.isPairing(launch)) { return #reopen };
    var fresh : ?Blob = null;
    loop {
      let now = Time.now();
      if (telegramConfig.clientId != ?botId) { return #unavailable };
      let ?use = bindMiniAppLaunch(caller, launch, now) else return #reopen;
      let previous = use.grant;
      switch (telegramMiniAppUsers.get(launch.profile.id)) {
        case (?subject) {
          let ?member = telegramOwners.get(subject) else return #unavailable;
          let ?link = telegramLinks.get(member) else return #unavailable;
          let ?seed = telegramSignInSeeds.get(member) else return #unavailable;
          if (link.subject != subject or not accessControlState.userRoles.containsKey(member)) { return #unavailable };
          switch (previous) {
            case (?grant) {
              if (grant.member != member or grant.signer != Sessions.memberId(target, seed)) { return #reopen };
              // Retrying a request must not reapply potentially stale profile data.
            };
            case null { syncMiniAppProfile(member, launch.profile) };
          };
          return #signedIn(finishMiniApp(caller, sessionKey, launch, use, member, seed));
        };
        case null {
          if (previous != null) { return #reopen };
          if (not allowRegistration) { return #needsConfirmation };
          switch (fresh) {
            case null { fresh := ?(await ic.raw_rand()) };
            case (?seed) {
              // Recheck the mapping and replay state after raw_rand before
              // writing, so concurrent sign-ins can never create two members.
              let subject = miniAppSubject(launch.profile.id);
              let member = createTelegramMember(subject, seed, "", null);
              syncMiniAppProfile(member, launch.profile);
              telegramMiniAppUsers.add(launch.profile.id, subject);
              return #signedIn(finishMiniApp(caller, sessionKey, launch, use, member, seed));
            };
          };
        };
      };
    };
  };

  func finishMiniApp(caller : Principal, sessionKey : Blob, launch : MiniApp.Launch, use : Telegram.LaunchUse, member : Principal, seed : Blob) : Telegram.SignIn {
    telegramLaunches.add(launch.digest, {
      use with grant = ?{ member; signer = Sessions.memberId(target, seed) };
    });
    signIns.remove(caller);
    sessions.prepare(caller, sessionKey, seed, member);
  };

  func syncMiniAppProfile(member : Principal, verified : Verifier.MiniAppProfile) {
    let profile = users.get(member) ?? Runtime.trap("User not found");
    let link = telegramLinks.get(member) ?? Runtime.trap("Telegram link unavailable");
    let username = if (verified.username == "" or verified.username == profile.username) {
      profile.username;
    } else {
      switch (UsersLib.getByUsername(usernames, users, verified.username)) {
        case (?other) { if (other.id == member) { verified.username } else { profile.username } };
        case null { verified.username };
      };
    };
    if (username != profile.username) {
      if (profile.username != "") { usernames.remove(profile.username) };
      usernames.add(username, member);
    };
    let displayName = if (verified.displayName == "") { profile.displayName } else { verified.displayName };
    let avatarUrl = if (verified.avatarUrl != null) { verified.avatarUrl } else { profile.avatarUrl };
    users.add(member, { profile with username; displayName; avatarUrl });
    if (verified.username != "" and verified.username != link.username) {
      telegramLinks.add(member, { link with username = verified.username });
    };
  };

  func createTelegramMember(subject : Text, seed : Blob, username : Text, avatarUrl : ?Text) : Principal {
    let id = Sessions.memberId(target, seed);
    if (accessControlState.userRoles.containsKey(id) or users.containsKey(id)) { Runtime.trap("User already exists") };
    // Leave the first Internet Identity owner's bootstrap slot available.
    accessControlState.userRoles.add(id, #user);
    let handle = if (username != "" and UsersLib.getByUsername(usernames, users, username) == null) { ?username } else { null };
    ignore UsersLib.setVerifiedTelegramUsername(users, usernames, id, handle, avatarUrl, null);
    telegramSignInSeeds.add(id, seed);
    telegramOwners.add(subject, id);
    telegramLinks.add(id, { subject; username; linkedAt = Time.now() });
    id;
  };

  func ensureSigner(member : Principal, fresh : Blob) : Blob {
    let ?seed = telegramSignInSeeds.get(member) else {
      telegramAliases.add(Sessions.memberId(target, fresh), member);
      telegramSignInSeeds.add(member, fresh);
      return fresh;
    };
    seed;
  };

  public shared ({ caller }) func completeTelegramSignIn(idToken : Text, sessionKey : Blob) : async Telegram.SignIn {
    checkDeviceKey(caller, sessionKey);
    if (not signIns.containsKey(caller)) { Runtime.trap("Start Telegram sign-in first") };
    let fresh = await ic.raw_rand();
    let verified = await* verifyTelegram(caller, idToken, #login);
    rememberTelegramUser(verified);
    // Read ownership after the final await so simultaneous sign-ins and
    // profile links cannot create separate members for the same subject.
    let (member, seed) = switch (telegramOwners.get(verified.subject)) {
      case (?id) {
        let ?link = telegramLinks.get(id) else Runtime.trap("Telegram link unavailable");
        if (link.subject != verified.subject or not accessControlState.userRoles.containsKey(id)) {
          Runtime.trap("Telegram link unavailable");
        };
        (id, ensureSigner(id, fresh));
      };
      case null {
        (createTelegramMember(verified.subject, fresh, verified.username, verified.avatarUrl), fresh);
      };
    };
    sessions.prepare(caller, sessionKey, seed, member);
  };

  public shared ({ caller }) func recoverLegacyTelegramAccount(idToken : Text) : async () {
    let verified = await* verifyTelegram(caller, idToken, #login);
    if (verified.userId == null or not telegramOwners.containsKey(verified.subject)) {
      Runtime.trap("Could not recover your Telegram account. Try again.");
    };
    rememberTelegramUser(verified);
  };

  public query ({ caller }) func getTelegramSignInSignature() : async Blob {
    sessions.fetch(caller);
  };

  public shared ({ caller }) func completeTelegramLink(idToken : Text) : async Users.User {
    requireTelegramMember(caller);
    let fresh = await ic.raw_rand();
    let verified = await* verifyTelegram(caller, idToken, #link);
    requireTelegramMember(caller);
    let userId = verified.userId ?? Runtime.trap(Verifier.missingUserId);
    switch (telegramOwners.get(verified.subject)) {
      case (?principal) {
        if (principal != caller) { Runtime.trap("This Telegram account is already linked to another member") };
      };
      case null {};
    };
    // The member has authenticated with both Internet Identity and Telegram.
    // If they previously signed up in the Mini App, move its Telegram login
    // to this profile. Never take a Telegram link away from another II member.
    let miniSubject = miniAppSubject(userId);
    if (telegramMiniAppUsers.get(userId) == ?miniSubject and telegramOwners.get(miniSubject) != ?caller) {
      releaseMiniAppRegistration(userId);
    };
    rememberTelegramUser(verified);
    // Username collision validation precedes link mutation. A trap rolls back
    // this whole final message, preserving the old profile/link and nonce.
    let role = RolesLib.effectiveRole(accessControlState, users, owner, caller);
    let saved = UsersLib.setVerifiedTelegramUsername(users, usernames, caller, ?verified.username, verified.avatarUrl, role);
    switch (telegramLinks.get(caller)) {
      case (?old) {
        if (old.subject != verified.subject) {
          revokeTelegramAccess(caller);
          telegramOwners.remove(old.subject);
        };
      };
      case null {};
    };
    telegramLinks.add(caller, { subject = verified.subject; username = verified.username; linkedAt = Time.now() });
    telegramOwners.add(verified.subject, caller);
    // The numeric ID from the signed token must resolve to the linked member
    // before the caller receives a successful sync response.
    if (telegramMiniAppUsers.get(userId) != ?verified.subject) {
      Runtime.trap(Verifier.missingUserId);
    };
    ignore ensureSigner(caller, fresh);
    { saved with role };
  };

  public shared ({ caller }) func unlinkTelegram() : async Users.User {
    requireTelegramMember(caller);
    switch (telegramLinks.get(caller)) {
      case (?link) {
        revokeTelegramAccess(caller);
        telegramOwners.remove(link.subject);
        telegramLinks.remove(caller);
      };
      case null {};
    };
    telegramChallenges.remove(caller);
    let user = users.get(caller) ?? Runtime.trap("User not found");
    { user with role = RolesLib.effectiveRole(accessControlState, users, owner, caller) };
  };
};
