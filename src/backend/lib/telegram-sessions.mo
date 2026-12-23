import CertifiedData "mo:core/CertifiedData";
import Int "mo:core/Int";
import Iter "mo:core/Iter";
import Map "mo:core/Map";
import Principal "mo:core/Principal";
import Runtime "mo:core/Runtime";
import Time "mo:core/Time";
import CanisterSigs "mo:ic-certification/CanisterSigs";
import CertTree "mo:ic-certification/CertTree";
import ReqData "mo:ic-certification/ReqData";
import Sha256 "mo:sha2/Sha256";
import Telegram "../types/telegram";

module {
  public func memberId(target : Principal, seed : Blob) : Principal {
    CanisterSigs.selfAuthenticatingPrincipal(CanisterSigs.publicKey(target, seed));
  };

  // Only the device that started login may collect a delegation, and only
  // for this canister. Session keys never appear in the member directory.
  public class Sessions(target : Principal) {
    let tree = CertTree.Ops(CertTree.newStore());
    let pending = Map.empty<Principal, { path : CertTree.Path; expiresAt : Int }>();

    public func prepare(caller : Principal, key : Blob, seed : Blob, member : Principal) : Telegram.SignIn {
      let now = Time.now();
      let expiration = (now + 86_400_000_000_000).toNat();
      let requestId = ReqData.hash([
        ("pubkey", #blob(key)),
        ("expiration", #nat(expiration)),
        ("targets", #array([#blob(target.toBlob())])),
      ]);
      let digest = Sha256.new();
      digest.writeBlob("\1Aic-request-auth-delegation");
      digest.writeBlob(requestId);
      let path : CertTree.Path = ["sig", Sha256.fromBlob(seed), digest.sum()];
      for ((device, entry) in pending.entries().toArray().values()) {
        if (device == caller or entry.expiresAt <= now) {
          tree.delete(entry.path);
          pending.remove(device);
        };
      };
      pending.add(caller, { path; expiresAt = now + 120_000_000_000 });
      tree.put(path, "");
      tree.setCertifiedData();
      { memberId = member; publicKey = CanisterSigs.publicKey(target, seed); expiration; target };
    };

    public func fetch(caller : Principal) : Blob {
      let entry = pending.get(caller) ?? Runtime.trap("No pending Telegram sign-in");
      if (entry.expiresAt <= Time.now()) { Runtime.trap("Telegram sign-in expired") };
      let certificate = CertifiedData.getCertificate() ?? Runtime.trap("Certificate unavailable");
      CanisterSigs.signature(certificate, tree.reveal(entry.path));
    };
  };
};
