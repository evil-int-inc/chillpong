module {
  public type Config = { clientId : ?Text };
  public type ConfigState = { var clientId : ?Text };
  public type Link = { subject : Text; username : Text; linkedAt : Int };
  public type Challenge = {
    nonce : Text;
    clientId : Text;
    createdAt : Int;
    expiresAt : Int;
  };
  public type LinkRequest = { clientId : Text; nonce : Text; expiresAt : Int };
  public type SignIn = { memberId : Principal; publicKey : Blob; expiration : Nat; target : Principal };
  public type MiniAppSignIn = { #signedIn : SignIn; #reopen; #needsConfirmation; #unavailable };
  public type MiniAppLink = { userId : Text; username : Text };
  public type LaunchUse = {
    expiresAt : Int;
    device : ?Principal;
    grant : ?{ member : Principal; signer : Principal };
  };
  public type CachedKeys = { body : Text; expiresAt : Int };
  public type CacheState = { var keys : ?CachedKeys };
};
