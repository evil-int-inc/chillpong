import Blob "mo:core/Blob";
import Iter "mo:core/Iter";
import Map "mo:core/Map";
import Principal "mo:core/Principal";
import Runtime "mo:core/Runtime";
import Text "mo:core/Text";
import Time "mo:core/Time";
import AccessControl "mo:caffeineai-authorization/access-control";
import CanisterSigs "mo:ic-certification/CanisterSigs";
import Sha256 "mo:sha2/Sha256";

mixin (
  accessControlState : AccessControl.AccessControlState,
  resolveMember : Principal -> Principal,
  isTelegram : Principal -> Bool,
) {
  public type BrowserSignIn = { chain : Text; memberId : Principal; telegram : Bool };
  type Approval = { grant : BrowserSignIn; device : Principal; expiresAt : Int };
  transient let approvals = Map.empty<Blob, Approval>();

  // The browser hands off a signed delegation narrowed to the backend and the
  // originating device's key. The relay never needs either private key.
  public shared ({ caller }) func approveBrowserSignIn(deviceKey : Blob, code : Text, chain : Text) : async () {
    let memberId = resolveMember(caller);
    if (caller.isAnonymous() or not accessControlState.userRoles.containsKey(memberId)) {
      Runtime.trap("Sign in before approving this device");
    };
    if (deviceKey.size() != 91 or code.size() != 12 or chain.size() > 16_384 or not validCode(code)) {
      Runtime.trap("Invalid sign-in approval");
    };
    let now = Time.now();
    for ((digest, approval) in approvals.entries().toArray().values()) {
      if (approval.expiresAt <= now) { approvals.remove(digest) };
    };
    let digest = Sha256.fromBlob(code.encodeUtf8());
    if (approvals.containsKey(digest) or approvals.size() >= 500) {
      Runtime.trap("Retry sign-in approval");
    };
    approvals.add(digest, {
      grant = { chain; memberId; telegram = isTelegram(caller) };
      device = CanisterSigs.selfAuthenticatingPrincipal(deviceKey);
      expiresAt = now + 300_000_000_000;
    });
  };

  public query ({ caller }) func readBrowserSignIn(code : Text) : async ?BrowserSignIn {
    if (caller.isAnonymous() or not validCode(code)) { return null };
    let ?approval = approvals.get(Sha256.fromBlob(code.encodeUtf8())) else return null;
    // Reading again with the same key is safe and permits a network retry.
    if (approval.device != caller or approval.expiresAt <= Time.now()) { return null };
    ?approval.grant;
  };

  func validCode(code : Text) : Bool {
    if (code.size() != 12) { return false };
    for (c in code.chars()) {
      if (not ((c >= '0' and c <= '9') or (c >= 'a' and c <= 'f'))) { return false };
    };
    true;
  };
};
