import Blob "mo:core/Blob";
import Map "mo:core/Map";

module {
  type OldActor = { telegramLaunches : Map.Map<Blob, Int> };
  type Use = { expiresAt : Int; device : ?Principal; grant : ?{ member : Principal; signer : Principal } };
  type NewActor = { telegramLaunches : Map.Map<Blob, Use> };

  public func migration(old : OldActor) : NewActor {
    let telegramLaunches = Map.empty<Blob, Use>();
    for ((digest, expiresAt) in old.telegramLaunches.entries()) {
      // Keep rejecting previously consumed proofs that have no device binding.
      telegramLaunches.add(digest, { expiresAt; device = null; grant = null });
    };
    { telegramLaunches };
  };
};
