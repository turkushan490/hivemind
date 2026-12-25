// R175: where the chat's browser gets a login from. The model never sees or writes a password: it only asks to log in,
// this code finds the login and the browser code fills it in. The vault (R179) takes over with setSecretSource; without
// it, a login the owner typed in this chat himself is used, else he is asked.

export interface Login {
  username: string;
  password: string;
  /** The current one-time code, when the source can make it. */
  totp?: string;
}
export interface LoginNeed {
  need: 'choose' | 'ask' | 'denied';
  why: string;
  items?: { id: string; name: string }[];
}
export interface SecretSource {
  loginFor(o: { userId: string; chatId: string; origin: string; item?: string }): Promise<Login | LoginNeed>;
  /** "Stay logged in" (only when the owner ticked it): the vault keeps the cookies encrypted. Not used yet. */
  saveSession?(userId: string, origin: string, state: string): Promise<void>;
  loadSession?(userId: string, origin: string): Promise<string | undefined>;
}

const none: SecretSource = { loginFor: async () => ({ need: 'ask', why: 'there is no saved login for this site' }) };
let source: SecretSource = none;
export const secretSource = () => source;
export const setSecretSource = (s: SecretSource | undefined) => void (source = s ?? none);

const unquote = (s: string) => s.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '').trim();
const LABEL_PW = /(?:^|[^\p{L}])(?:password|passwort|passphrase|wachtwoord|pass|pwd|pw|ww)\s*(?:is|=|:|→|->)?\s*(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|(\S+))/iu;
const LABEL_USER = /(?:^|[^\p{L}])(?:user ?name|user|login|e-?mail(?: address)?|account|gebruikersnaam|gebruiker|inlognaam)\s*(?:is|=|:|→|->)\s*(\S+)/iu;
const EMAIL = /[^\s"'<>(),;:]+@[^\s"'<>(),;:]+\.[a-z]{2,}/i;

/**
 * A login the owner typed himself ("username: anna, password: x", "anna / x" with the name known), newest message first.
 * Only what is clearly there; anything else = undefined, and he is asked.
 */
export function typedLogin(messages: string[], username?: string): Login | undefined {
  for (const text of [...messages].reverse()) {
    const pw = LABEL_PW.exec(text);
    const quoted = pw?.[1] ?? pw?.[2] ?? pw?.[3];
    let password = quoted ?? (pw?.[4] ? unquote(pw[4]) : undefined);
    // "the password is in the vault", "password?": words of a sentence, not a password.
    if (!quoted && password && (/^(is|in|the|my|for|and|of|to|op|van|de|het|mijn|en|staat|field|manager|reset)$/i.test(password) || /^[?.,!:;]*$/.test(password))) password = undefined;
    // A comma right after an unquoted password belongs to the sentence.
    if (!quoted && password) password = password.replace(/,$/, '');
    let user = username?.trim() || undefined;
    if (user && !text.toLowerCase().includes(user.toLowerCase())) user = undefined;
    user ??= EMAIL.exec(text)?.[0] ?? (LABEL_USER.exec(text)?.[1] && unquote(LABEL_USER.exec(text)![1]).replace(/,$/, ''));
    if (!password && user) {
      const after = text.slice(text.toLowerCase().indexOf(user.toLowerCase()) + user.length);
      password = /^\s*[/|]\s*(\S+)/.exec(after)?.[1];
    }
    if (user && password && user !== password) return { username: user, password };
  }
  return undefined;
}

/** Did the owner name this site himself: its host, or a domain it belongs to ("example.com" for login.example.com)? */
export function ownerNamed(host: string, messages: string[]): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '');
  const named = messages.flatMap((m) => m.toLowerCase().match(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/g) ?? []).map((x) => x.replace(/^www\./, ''));
  // "co.uk" alone is no site: a two-part name with a very short first part only counts when it is the host itself.
  return named.some((d) => d === h || (h.endsWith(`.${d}`) && d.split('.').length >= 2 && !/^(co|com|org|net|gov|ac|edu)\.[a-z]{2}$/.test(d)));
}
