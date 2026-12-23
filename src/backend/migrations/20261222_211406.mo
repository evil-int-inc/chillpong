import Map "mo:core/Map";

module {
  type OldActor = {};
  type NewActor = {
    telegramSignInSeeds : Map.Map<Principal, Blob>;
    telegramAliases : Map.Map<Principal, Principal>;
  };

  public func migration(_old : OldActor) : NewActor {
    // Existing links keep their member IDs. Create aliases lazily on sign-in.
    { telegramSignInSeeds = Map.empty(); telegramAliases = Map.empty() };
  };
};
