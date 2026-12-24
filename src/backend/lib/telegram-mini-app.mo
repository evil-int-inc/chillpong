import Array "mo:core/Array";
import Blob "mo:core/Blob";
import Iter "mo:core/Iter";
import Map "mo:core/Map";
import Nat "mo:core/Nat";
import Text "mo:core/Text";
import Sha256 "mo:sha2/Sha256";
import NaCl "mo:tweetnacl";
import Verifier "telegram-verifier";

module {
  // https://core.telegram.org/bots/webapps#validating-data-for-third-party-use
  let productionKey : Blob = "\e7\bf\03\a2\fa\46\02\af\45\80\70\3d\88\dd\a5\bb\59\f3\2e\d8\b0\2a\56\c1\87\fe\7d\34\ca\ed\24\2d";
  public type Launch = { userId : Text; username : Text; startParam : ?Text; digest : Blob; expiresAt : Int };

  // URLSearchParams decodes the values exactly once. Reconstruct the signed
  // message here, including unknown fields, without re-serializing the JSON.
  public func verify(fields : [(Text, Text)], botId : Text, now : Int) : ?Launch {
    if (fields.size() < 3 or fields.size() > 32) { return null };
    let params = Map.empty<Text, Text>();
    var size = 0;
    for ((key, value) in fields.values()) {
      size += key.encodeUtf8().size() + value.encodeUtf8().size();
      if (size > 8_192 or key == "" or key.size() > 64 or params.containsKey(key)) { return null };
      for (c in key.chars()) {
        if (not ((c >= 'a' and c <= 'z') or (c >= '0' and c <= '9') or c == '_')) { return null };
      };
      if (value.contains(#char '\n') or value.contains(#char '\r')) { return null };
      params.add(key, value);
    };
    params.remove("hash");
    let ?encoded = params.take("signature") else return null;
    if (encoded.size() != 86 and not (encoded.size() == 88 and encoded.endsWith(#text "=="))) { return null };
    let ?signature = Verifier.base64UrlDecode(encoded.trimEnd(#char '=')) else return null;
    if (signature.size() != 64) { return null };
    let ?date = params.get("auth_date") else return null;
    if (date.size() > 12) { return null };
    let ?seconds = Nat.fromText(date) else return null;
    if (seconds.toText() != date) { return null };
    let issued : Int = seconds * 1_000_000_000;
    let expiresAt = issued + Verifier.challengeLifetime;
    if (issued > now + 30_000_000_000 or expiresAt <= now) { return null };
    let ?user = params.get("user") else return null;
    let ?profile = Verifier.miniAppProfile(user) else return null;
    let lines = params.entries().map(func((key, value)) = key # "=" # value);
    let message = (botId # ":WebAppData\n" # lines.join("\n")).encodeUtf8();
    if (not NaCl.SIGN.DETACHED.verify(message.toArray(), signature.toArray(), productionKey.toArray())) { return null };
    // Identify replays by the signed message, independent of order, hash and padding.
    ?{ userId = profile.id; username = profile.username; startParam = params.get("start_param"); digest = Sha256.fromBlob(message); expiresAt };
  };
};
