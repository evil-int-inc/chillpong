import Map "mo:core/Map";

module {
  type NewActor = {
    telegramMiniAppUsers : Map.Map<Text, Text>;
    telegramLaunches : Map.Map<Blob, Int>;
  };

  public func migration(_old : {}) : NewActor {
    // Only signed profile claims can associate an OpenID subject with a user ID.
    { telegramMiniAppUsers = Map.empty(); telegramLaunches = Map.empty() };
  };
};
