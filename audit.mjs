import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, lstat, mkdir, readdir, readFile, readlink, realpath, stat, writeFile } from 'node:fs/promises';
import { arch, homedir, platform, release } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { defaultIgnoredDirs, protectedPath } from './tools.mjs';
import { performance } from 'node:perf_hooks';

export const auditSchemaVersion = 'neon.audit.v1';
export const auditSanitizationVersion = 2;
const beforeStatesSymbol = Symbol.for('neon.beforeStates');
export const trajectorySchemaVersion = 'neon.training.trajectory.v1';
export const shellStepSchemaVersion = 'neon.training.shell-step.v1';
export const editStepSchemaVersion = 'neon.training.edit-step.v1';
export const preferencePairSchemaVersion = 'neon.training.preference.v1';

const safePlaceholderValuePattern = /^(?:true|false|null|undefined|none|nil|empty|\[redacted[^\]]*\]|\$\{[^}]+\}|\$[A-Z_][A-Z0-9_]*|process\.env\.[A-Za-z0-9_]+|os\.environ(?:\.get)?\([^)]*\)|env\.[A-Za-z0-9_]+|<[^>]+>|\[(?:PAD|CLS|SEP|UNK|MASK|BOS|EOS|IMG|AUDIO|VIDEO)\])$/i;
const nonSecretTokenKeyPattern = /^(?:bos|eos|pad|unk|sep|cls|mask|max|min|num|total|input|output|prompt|thought|cached|next|prev|cur|current|last|first|word|sub|char|lex|ast|end|start|special|stop|fill|fim|prefix|suffix|middle|context|window|target|source|decoded|encoded|batch|seq|sequence)[_.-]?tokens?$/i;
const nonSecretPassKeyPattern = /^(?:forward|backward|first|second|third|next|prev|last|single|multi|full|half|render|shader|test|check|build|lint|ci|by|dry|one|two)[_.-]pass$/i;

const passwordKeyCore = '(?:password|passwd|passphrase|pgpass)';
const prefixedPassPwdCore = '[A-Za-z0-9_.-]{1,32}[_.-](?:pass|pwd)';
const prefixedAuthCore = '[A-Za-z0-9_.-]{1,32}[_.-]auth';
const awsOrBase64SecretKeyPattern = /(?:^|[_.-])(?:aws[_.-]?secret[_.-]?access[_.-]?key|secret[_.-]?access[_.-]?key|private[_.-]?key|aws[_.-]?session[_.-]?token)$/i;
const strongSecretKeyCore = '(?:aws[_.-]?secret[_.-]?access[_.-]?key|secret[_.-]?access[_.-]?key|aws[_.-]?session[_.-]?token|client[_.-]?secret|app[_.-]?secret|signing[_.-]?secret|webhook[_.-]?secret|jwt[_.-]?secret|cookie[_.-]?secret|session[_.-]?secret|api[_.-]?secret|secret[_.-]?key|secret|credential|credentials|api[_.-]?key|x-api-key|x-goog-api-key|access[_.-]?key(?:[_.-]?id)?|account[_.-]?key|shared[_.-]?access[_.-]?key|shared[_.-]?access[_.-]?signature|private[_.-]?key|signing[_.-]?key|encryption[_.-]?key|access[_.-]?token|refresh[_.-]?token|auth[_.-]?token|session[_.-]?token|bearer[_.-]?token|id[_.-]?token|csrf[_.-]?token|api[_.-]?token|bot[_.-]?token|github[_.-]?token|gh[_.-]?token|gitlab[_.-]?token|slack[_.-]?token|telegram[_.-]?token|npm[_.-]?token|hf[_.-]?token|oauth[_.-]?token|jwt[_.-]?token|jwt|authorization|proxy-authorization|cookie|set-cookie)';

const passwordKeyNamePattern = new RegExp(`(?:(?:^|[_.-])${passwordKeyCore}|^${prefixedPassPwdCore})$`, 'i');
const strictSensitiveKeyNamePattern = new RegExp(`(?:(?:^|[_.-])(?:${passwordKeyCore}|${strongSecretKeyCore})|^${prefixedPassPwdCore}|^${prefixedAuthCore}|^[A-Za-z0-9_.-]{1,32}[_.-]token)$`, 'i');
const bareTokenKeyNamePattern = /^token$/i;
const barePwdKeyNamePattern = /^pwd$/i;
const bareAuthKeyNamePattern = /(?:^|[_.-])auth$/i;
const safeAuthModeValuePattern = /^(?:none|basic|bearer|oauth|oauth2|jwt|token|saml|sso|oidc|digest|tls|mtls|api[_-]?key|session|cookie|anonymous|public|required|optional|enabled|disabled|true|false)$/i;
const knownTokenEnumSet = new Set([
  'IDENTIFIER', 'IDENT', 'EOF', 'EOL', 'BOS', 'EOS', 'PAD', 'UNK', 'CLS', 'SEP', 'MASK',
  'NUMBER', 'STRING', 'BOOLEAN', 'NULL', 'KEYWORD', 'OPERATOR', 'PUNCTUATION', 'PUNCT',
  'WHITESPACE', 'COMMENT', 'NEWLINE', 'INDENT', 'DEDENT', 'LPAREN', 'RPAREN', 'LBRACE',
  'RBRACE', 'LBRACKET', 'RBRACKET', 'COMMA', 'COLON', 'SEMICOLON', 'DOT', 'EQUALS',
  'PLUS', 'MINUS', 'STAR', 'SLASH', 'ARROW', 'LITERAL', 'NAME', 'OP', 'TEXT', 'WORD',
  'SYMBOL', 'START', 'END', 'STOP', 'SPECIAL', 'UNKNOWN', 'INVALID', 'ERROR',
]);
const knownCodeObjectPrefixPattern = /^(?:os|sys|env|process|config|cfg|req|res|ctx|form|formData|getpass|keyring|vault|secrets|prompt|readline|cli|args|params|opts|options|self|this|tokenizer|document|window|localStorage|sessionStorage|crypto|hashlib|bcrypt|argon2)\./i;
const knownCodeFunctionCallPattern = /^(?:getpass|input|prompt|getenv|readline|readPassword|hashPassword|verifyPassword|next|iter|len|str|int|float|bool|list|dict|set|tuple|tokenizer|tokenize|encode|decode|parse|format|hash|verify|computeHash|getConfigValue|parseToken)\(/i;
const commonShortPasswordVarPattern = /^(?:input|value|val|pass|pwd|pw|secret|text|str|raw|arg|key|data|entry|field|param|other|expected|actual|next|prev|old|new|current|default|candidate|provided|stored|hashed|plain)$/i;
const allCapsKeyNamePattern = /^[A-Z][A-Z0-9_]*$/;
const typeAnnotationValuePattern = /^(?:string|number|boolean|any|unknown|never|void|object|symbol|bigint|str|int|float|bool|bytes|dict|list|optional|required|string\[\]|number\[\])(?:\??[),:=].*)?$/i;
const connStringContextPattern = /(?:^|[;\s"'`]|\\[nrt])(?:Server|Data Source|Host|Address|Port|User Id|Uid|Username|User|Database|Initial Catalog|Driver|Provider|DSN|AccountName|DefaultEndpointsProtocol|BlobEndpoint|Endpoint|SslMode|Encrypt|TrustServerCertificate|CONNECTION_STRING|DATABASE_URL)[ \t]*=/i;
const multiConnKvLinePattern = /(?:^|[;\s"'`]|\\[nrt])[A-Za-z][A-Za-z0-9_]*(?: [A-Za-z0-9_]+){0,2}=(?:(?:\\"(?:[^"\\\r\n]|\\\\\\"|\\\\|\\(?!"))*\\"|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^;\r\n"']+));[\t ]*[A-Za-z][A-Za-z0-9_]*(?: [A-Za-z0-9_]+){0,2}=/;

const cookieAttributeNames = new Set([
  'path', 'domain', 'expires', 'max-age', 'samesite', 'httponly', 'secure', 'priority', 'partitioned',
]);

function redactCookieList(rawCookieStr, isSetCookie = false) {
  return rawCookieStr.split(';').map((part, idx) => {
    const eqIdx = part.indexOf('=');
    if (eqIdx < 0) return part;
    const namePart = part.slice(0, eqIdx);
    const valPart = part.slice(eqIdx + 1);
    // Per RFC 6265: `Cookie:` headers contain ONLY cookie pairs (no attributes);
    // `Set-Cookie:` attributes can only appear AFTER the primary name=value pair (`idx > 0`).
    if (isSetCookie && idx > 0 && cookieAttributeNames.has(namePart.trim().toLowerCase())) return part;
    const trimmedVal = valPart.trim();
    if (!trimmedVal) return part;
    const leadingWs = valPart.match(/^[ \t]*/)?.[0] || '';
    const trailingWs = valPart.match(/[ \t]*$/)?.[0] || '';
    if (trimmedVal.startsWith('\\\\\\"') && trimmedVal.endsWith('\\\\\\"') && trimmedVal.length >= 8) {
      const inner = trimmedVal.slice(4, -4).trim();
      if (!inner || safePlaceholderValuePattern.test(inner)) return part;
      return `${namePart}=${leadingWs}\\\\\\"[redacted]\\\\\\"${trailingWs}`;
    }
    if (trimmedVal.startsWith('\\"') && trimmedVal.endsWith('\\"') && trimmedVal.length >= 4) {
      const inner = trimmedVal.slice(2, -2).trim();
      if (!inner || safePlaceholderValuePattern.test(inner)) return part;
      return `${namePart}=${leadingWs}\\"[redacted]\\"${trailingWs}`;
    }
    if (
      (trimmedVal.startsWith('"') && trimmedVal.endsWith('"') && trimmedVal.length >= 2) ||
      (trimmedVal.startsWith("'") && trimmedVal.endsWith("'") && trimmedVal.length >= 2)
    ) {
      const q = trimmedVal[0];
      const inner = trimmedVal.slice(1, -1).trim();
      if (!inner || safePlaceholderValuePattern.test(inner)) return part;
      return `${namePart}=${leadingWs}${q}[redacted]${q}${trailingWs}`;
    }
    if (safePlaceholderValuePattern.test(trimmedVal)) return part;
    return `${namePart}=${leadingWs}[redacted]${trailingWs}`;
  }).join(';');
}

function isLikelyBasicAuthBase64(token) {
  if (!token || token.length < 4 || token.length > 512) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(token)) return false;
  try {
    const decoded = Buffer.from(token, 'base64').toString('utf8');
    // HTTP Basic credentials decode to `username:password` (supporting ASCII and valid UTF-8 passwords,
    // disallowing control characters or invalid UTF-8 replacement chars) with canonical base64 round-trip.
    if (!decoded || decoded.includes('\ufffd') || /[\x00-\x1f\x7f]/.test(decoded)) return false;
    const colonIdx = decoded.indexOf(':');
    if (colonIdx <= 0 || colonIdx > 128) return false;
    const passLen = decoded.length - colonIdx - 1;
    if (passLen < 1 || passLen > 256) return false;
    const reencoded = Buffer.from(decoded, 'utf8').toString('base64').replace(/=+$/, '');
    return reencoded === token.replace(/=+$/, '');
  } catch {
    return false;
  }
}

function isJsStatementBoundaryChar(fullStr, idx) {
  if (idx < 0) return true;
  const ch = fullStr[idx];
  if (ch === '\n' || ch === '\r' || ch === ';' || ch === '{' || ch === '}' || ch === '"') return true;
  // Also recognize JSON-serialized newline/tab escapes (`\n`, `\r`, `\t`) inside stringified tool results.
  if (idx >= 1 && fullStr[idx - 1] === '\\' && (ch === 'n' || ch === 'r' || ch === 't')) {
    let bs = 0;
    for (let k = idx - 1; k >= 0 && fullStr[k] === '\\'; k--) bs++;
    if (bs % 2 === 1) return true;
  }
  return false;
}

function stripJsonEscapePrefix(fullStr, bsIdx, rawWord) {
  if (bsIdx >= 0 && fullStr[bsIdx] === '\\' && rawWord.length > 1 && (rawWord[0] === 'n' || rawWord[0] === 'r' || rawWord[0] === 't')) {
    let bs = 0;
    for (let k = bsIdx; k >= 0 && fullStr[k] === '\\'; k--) bs++;
    if (bs % 2 === 1) return { word: rawWord.slice(1), boundaryIdx: bsIdx + 1 };
  }
  return { word: rawWord, boundaryIdx: bsIdx };
}

function isPrecededByJsDeclaration(fullStr, offset) {
  // Exact O(spaces) backward scan with NO artificial fixed lookbehind window so arbitrary runs of spaces
  // (e.g. `PASSWORD=let   ...   API_KEY=secret`) never fabricate a statement boundary.
  let i = offset - 1;
  while (i >= 0 && (fullStr[i] === ' ' || fullStr[i] === '\t')) i--;
  if (i < 0) return false;
  const wordEnd = i + 1;
  while (i >= 0 && ((fullStr[i] >= 'a' && fullStr[i] <= 'z') || (fullStr[i] >= 'A' && fullStr[i] <= 'Z'))) i--;
  const parsedWord = stripJsonEscapePrefix(fullStr, i, fullStr.slice(i + 1, wordEnd));
  const word = parsedWord.word;
  i = parsedWord.boundaryIdx;
  if (word !== 'const' && word !== 'let' && word !== 'var' && word !== 'return') return false;
  // Require a true statement boundary (`^`, `\n`, `;`, `{`, `}`, JSON `"` or `\n`) immediately before the keyword (or optional `export`).
  while (i >= 0 && (fullStr[i] === ' ' || fullStr[i] === '\t')) i--;
  if (isJsStatementBoundaryChar(fullStr, i)) return true;
  if (word !== 'return') {
    const expEnd = i + 1;
    while (i >= 0 && ((fullStr[i] >= 'a' && fullStr[i] <= 'z') || (fullStr[i] >= 'A' && fullStr[i] <= 'Z'))) i--;
    const parsedExp = stripJsonEscapePrefix(fullStr, i, fullStr.slice(i + 1, expEnd));
    if (parsedExp.word === 'export') {
      i = parsedExp.boundaryIdx;
      while (i >= 0 && (fullStr[i] === ' ' || fullStr[i] === '\t')) i--;
      if (isJsStatementBoundaryChar(fullStr, i)) return true;
    }
  }
  return false;
}

function isContractionApostrophe(str, idx) {
  if (idx <= 0 || idx + 1 >= str.length) return false;
  const prev = str[idx - 1];
  const next = str[idx + 1];
  const isLetter = c => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
  if (!isLetter(prev) || !isLetter(next)) return false;
  // Exclude Python string prefixes `r'`, `f'`, `b'`, `u'` when preceded by non-word char.
  const prev2 = idx >= 2 ? str[idx - 2] : '';
  const isWordChar = c => isLetter(c) || (c >= '0' && c <= '9') || c === '_';
  if (!isWordChar(prev2) && 'rfbuRFBU'.includes(prev)) return false;
  return true;
}

function getQuoteStateAt(fullStr, quoteOffset) {
  const lineStart = fullStr.lastIndexOf('\n', quoteOffset - 1) + 1;
  let inSingle = false;
  let inDouble = false;
  let inSingleInDouble = false;
  let escaped = false;
  for (let i = lineStart; i < quoteOffset; i++) {
    const ch = fullStr[i];
    if (escaped) {
      if (inDouble && (ch === 'n' || ch === 'r')) inSingleInDouble = false;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      if (inDouble) {
        if (!inSingleInDouble && isContractionApostrophe(fullStr, i)) continue;
        inSingleInDouble = !inSingleInDouble;
      } else {
        if (!inSingle && isContractionApostrophe(fullStr, i)) continue;
        inSingle = !inSingle;
      }
    } else if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      inSingleInDouble = false;
    }
  }
  return { inSingle, inDouble, inSingleInDouble };
}

function isClosingQuoteOnLine(fullStr, quoteOffset, quoteChar) {
  const state = getQuoteStateAt(fullStr, quoteOffset);
  if (quoteChar === '"') return state.inDouble;
  return state.inDouble ? state.inSingleInDouble : state.inSingle;
}

function isClosingEscapedDoubleQuoteOnLine(fullStr, escQuoteOffset) {
  const lineStart = fullStr.lastIndexOf('\n', escQuoteOffset - 1) + 1;
  let parity = 0;
  let inSingle = false;
  for (let i = lineStart; i < escQuoteOffset; i++) {
    const ch = fullStr[i];
    if (ch === '\\' && i + 1 < escQuoteOffset) {
      const next = fullStr[i + 1];
      if (next === 'n' || next === 'r') {
        parity = 0;
        inSingle = false;
      } else if (next === '"' && !inSingle) {
        parity ^= 1;
      }
      i++;
    } else if (ch === '"') {
      parity = 0;
      inSingle = false;
    } else if (ch === "'" && parity === 0) {
      if (!inSingle && isContractionApostrophe(fullStr, i)) continue;
      inSingle = !inSingle;
    }
  }
  return parity === 1;
}

function looksLikeCodeExpression(val, {
  key = '',
  isPasswordKey = false,
  isStrongSecretKey = false,
  isBareTokenKey = false,
  isBarePwdKey = false,
  isBase64SecretKey = false,
  isAllCapsKey = false,
  hasSpacesAroundEq = false,
  hasColon = false,
  hasSemicolon = false,
  precededByDecl = false,
  precededByMember = false,
  precededByQuerySep = false,
  inObjectLiteral = false,
  nextNonWsChar = '',
} = {}) {
  const trimmed = String(val || '').trim();
  if (!trimmed || safePlaceholderValuePattern.test(trimmed)) return true;
  // URL query parameters (`?token=123456`, `&token=abc.def(secret)`) are NEVER source-code expressions.
  if (precededByQuerySep) return false;
  if (precededByDecl) {
    // Still redact hardcoded 4+ digit numeric credentials (including JS `_` separators) in declarations:
    // `const password = 123_456;`, `const token = 123456;`, `const api_key = 123456789;`.
    const isNumericSecret = /^\d[\d_]{3,}$/.test(trimmed) && trimmed.replace(/_/g, '').length >= 4;
    if ((isPasswordKey || isStrongSecretKey || isBarePwdKey || isBareTokenKey) && isNumericSecret) return false;
    return true;
  }
  // TypeScript / Python / Rust type annotations (`password: string`, `function setPassword(password: string): void`, `function f(token: Token) {}`)
  if (hasColon && typeAnnotationValuePattern.test(trimmed)) return true;
  if (hasColon && !isAllCapsKey && /^[A-Z][a-zA-Z0-9_]*(?:\[\])?[?,\])]*$/.test(trimmed) && !/^[A-Z0-9_]+(?:\[\])?[?,\])]*$/.test(trimmed)) {
    if (trimmed.endsWith(')') || trimmed.endsWith(',') || inObjectLiteral || nextNonWsChar === ')' || nextNonWsChar === ',' || nextNonWsChar === '}' || nextNonWsChar === ';' || nextNonWsChar === '|' || nextNonWsChar === '{') {
      return true;
    }
  }
  // JS/TS object literals & type definitions (`const obj = { password: value };`, `type Options = { password: SecretString };`)
  if (hasColon && inObjectLiteral && (nextNonWsChar === '}' || nextNonWsChar === ',' || nextNonWsChar === ';')) {
    if (/^[a-z_$][a-zA-Z_$]*$/.test(trimmed)) return true;
    if (/^[A-Z][a-zA-Z_$]*$/.test(trimmed) && !/^[A-Z_]+$/.test(trimmed)) return true;
  }
  // Explicit JS/Python function call or indexing/arrow/logical op:
  const isZeroArgCall = /^[A-Za-z_$][A-Za-z0-9_$]*\(\)$/.test(trimmed);
  const isDottedCall = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)+\(/.test(trimmed);
  const isBareCall = /^[A-Za-z_$][A-Za-z0-9_$]*\(/.test(trimmed);
  const isSpacedLowerCode = !isAllCapsKey && hasSpacesAroundEq;
  const isKnownRuntimeDottedCall = isDottedCall && knownCodeObjectPrefixPattern.test(trimmed);
  const isKnownFunctionCall = isBareCall && knownCodeFunctionCallPattern.test(trimmed);
  if (isZeroArgCall && (precededByMember || isSpacedLowerCode)) return true;
  // Known runtime/stdlib dotted calls (`password=os.getenv("PASSWORD")`, `password = os.getenv("PASSWORD")`) are preserved;
  // unknown dotted calls (`password = abc.def(secret)`, `PASSWORD=abc.def(secret)`) are ALWAYS redacted.
  if (isDottedCall && (precededByMember || (!isAllCapsKey && isKnownRuntimeDottedCall) || (isSpacedLowerCode && !isPasswordKey) || !(isPasswordKey || isStrongSecretKey || isAllCapsKey || isBareTokenKey))) return true;
  if (isBareCall && (
    precededByMember ||
    (!isAllCapsKey && isKnownFunctionCall) ||
    (isBareTokenKey && isSpacedLowerCode && /^[a-z_$][a-zA-Z0-9_$]*\([A-Za-z_$][A-Za-z0-9_$.]*[,)]?$/.test(trimmed)) ||
    (!isPasswordKey && !isAllCapsKey && !isBareTokenKey && (hasSpacesAroundEq || hasColon)) ||
    !(isPasswordKey || isStrongSecretKey || isAllCapsKey || isBarePwdKey || isBareTokenKey)
  )) return true;
  const isIndexing = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)*\[/.test(trimmed);
  const isKnownRuntimeIndexing = isIndexing && knownCodeObjectPrefixPattern.test(trimmed);
  if (isIndexing && (precededByMember || (!isAllCapsKey && isKnownRuntimeIndexing) || (!isPasswordKey && isSpacedLowerCode) || !(isPasswordKey || isAllCapsKey || isBareTokenKey))) return true;
  if ((/`|=>|\?\./.test(trimmed)) && (precededByMember || (!isPasswordKey && isSpacedLowerCode))) return true;
  if ((/\|\||&&/.test(trimmed)) && (precededByMember || (!isPasswordKey && isSpacedLowerCode))) return true;
  // Dotted identifier paths (`this.password = cfg.pw;`, `password = config.password`, `apiKey = config.apiKey`, `token = tokenizer.eos_token`):
  // Never exempt bare env/INI/YAML lines (`password = abc.def`, `PASSWORD = abc.def`, `token: abc.def`).
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(trimmed)) {
    if (precededByMember || (hasColon && inObjectLiteral)) return true;
    if (!isAllCapsKey && knownCodeObjectPrefixPattern.test(trimmed)) return true;
    if (isBareTokenKey && isSpacedLowerCode) return true;
    if (!isPasswordKey && !isStrongSecretKey && !isAllCapsKey && !isBareTokenKey && !isBarePwdKey && (hasSpacesAroundEq || hasColon)) return true;
  }
  // Filesystem paths (ONLY exempt for bare `pwd` or non-secret keys — NEVER for password, strong secret, or bare `token` keys)
  if (!isPasswordKey && !isStrongSecretKey && !isBase64SecretKey && !isBareTokenKey && /^(?:\.{0,2}\/|~\/|[A-Za-z]:\\)/.test(trimmed)) return true;
  // Pure numbers ONLY for short non-secret code values (never exempt passwords, strong secrets, ALL_CAPS, URL query params, or 4+ digit OTPs like `token: 123456`)
  if (!isPasswordKey && !isStrongSecretKey && !isAllCapsKey && !isBarePwdKey && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    if (!isBareTokenKey && trimmed.length <= 6) return true;
    if (isBareTokenKey && trimmed.length <= 3 && (hasSpacesAroundEq || inObjectLiteral)) return true;
  }
  // Bare single-identifier assignments with spaces around `=`:
  // Restrict strictly so INI/config credentials (`password = superSecret;`, `token = superSecret;`,
  // `api_key = correcthorsebatterystaple`, `access_token = my_secret_pw`) are ALWAYS redacted while JS camelCase
  // variables (`apiKey = geminiKeyEnv;`) and common short variable names (`password = input`) are preserved.
  if (hasSpacesAroundEq && !isAllCapsKey && /^[a-z_$][a-zA-Z_$]*$/.test(trimmed)) {
    if (isPasswordKey || isBareTokenKey) {
      if (commonShortPasswordVarPattern.test(trimmed)) return true;
      return false;
    }
    if (isStrongSecretKey) {
      if (hasSemicolon && /[a-z][A-Z]/.test(key) && /[a-z][A-Z]/.test(trimmed)) return true;
      return false;
    }
    if (hasSemicolon || commonShortPasswordVarPattern.test(trimmed)) return true;
  }
  return false;
}

function shouldRedactObjectKeyValue(key, value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || safePlaceholderValuePattern.test(trimmed)) return false;
  if (nonSecretTokenKeyPattern.test(key) || nonSecretPassKeyPattern.test(key)) return false;
  if (strictSensitiveKeyNamePattern.test(key)) return true;
  if (barePwdKeyNamePattern.test(key)) {
    // Preserve working-directory paths (`pwd: "/workspace/app"`), redact real password values (`pwd: "PrivateValue9876"`).
    if (/^(?:\.{0,2}\/|~\/|[A-Za-z]:\\)/.test(trimmed)) return false;
    return true;
  }
  if (bareAuthKeyNamePattern.test(key)) {
    // Preserve auth-mode identifiers (`auth: "oauth2"`), let sanitizeValue preserve HTTP scheme prefixes (`Basic [redacted]`),
    // and redact opaque credentials (`auth: "PrivateValue9876"`).
    if (safeAuthModeValuePattern.test(trimmed)) return false;
    if (/^(?:Bearer|Basic|Digest|Token|ApiKey)[ \t]+/i.test(trimmed)) return false;
    return true;
  }
  if (bareTokenKeyNamePattern.test(key)) {
    // In structured objects, bare `token` is redacted unless it matches a known AST/NLP token-kind enum (`IDENTIFIER`, `EOF`, etc.).
    if (knownTokenEnumSet.has(trimmed)) return false;
    return true;
  }
  return false;
}

const quotedAssignmentRegex = new RegExp(
  `(["']?((?:[A-Za-z0-9_.-]{0,32}[_.-])?(?:${passwordKeyCore}|${strongSecretKeyCore}|token)|${prefixedPassPwdCore}|${prefixedAuthCore}|pwd|auth)["']?[ \\t]*(?:(?<![=!<>])=(?!=)|:)[ \\t]*)(?:"((?:[^"\\\\\\n]|\\\\.){1,})"|'((?:[^'\\\\\\n]|\\\\.){1,})')`,
  'gi',
);

const unterminatedQuotedAssignmentRegex = new RegExp(
  `(["']?((?:[A-Za-z0-9_.-]{0,32}[_.-])?(?:${passwordKeyCore}|${strongSecretKeyCore}|token)|${prefixedPassPwdCore}|${prefixedAuthCore}|pwd|auth)["']?[ \\t]*(?:(?<![=!<>])=(?!=)|:)[ \\t]*)(?:"((?:[^"\\\\\\n]|\\\\.){1,}\\\\?)$|'((?:[^'\\\\\\n]|\\\\.){1,}\\\\?)$)`,
  'gim',
);

const escapedQuotedAssignmentRegex = new RegExp(
  `((?:\\\\")?((?:[A-Za-z0-9_.-]{0,32}[_.-])?(?:${passwordKeyCore}|${strongSecretKeyCore}|token)|${prefixedPassPwdCore}|${prefixedAuthCore}|pwd|auth)(?:\\\\")?[ \\t]*(?:(?<![=!<>])=(?!=)|:)[ \\t]*)\\\\"((?:[^"\\\\\\r\\n]|\\\\\\\\\\\\"|\\\\\\\\|\\\\(?!"))+)\\\\"`,
  'gi',
);

const escapedUnterminatedQuotedAssignmentRegex = new RegExp(
  `((?:\\\\")?((?:[A-Za-z0-9_.-]{0,32}[_.-])?(?:${passwordKeyCore}|${strongSecretKeyCore}|token)|${prefixedPassPwdCore}|${prefixedAuthCore}|pwd|auth)(?:\\\\")?[ \\t]*(?:(?<![=!<>])=(?!=)|:)[ \\t]*)\\\\"((?:[^"\\\\\\r\\n]|\\\\\\\\\\\\"|\\\\\\\\|\\\\(?!"))+(?:\\\\(?=$)|(?="|$)))`,
  'gim',
);

const unquotedAssignmentRegex = new RegExp(
  `(?:\\b|(?<=\\\\[nrt]))(((?:[A-Za-z0-9_.-]{0,32}[_.-])?(?:${passwordKeyCore}|${strongSecretKeyCore}|token)|${prefixedPassPwdCore}|${prefixedAuthCore}|pwd)([ \\t]*(?:(?<![=!<>])=(?!=)|:)[ \\t]*))(\\[redacted[^\\]]*\\]|\\$\\{[^}\\s]+\\}|(?:[^\\s'",;}\\x5d\`\\\\]|\\\\\\\\|\\\\(?![nrt"]))+)`,
  'gi',
);

const connStringPwdRegex = /((?:^|[;\s"'`]|\\[nrt])(?:Password|Pwd|AccountKey|SharedAccessKey|SharedAccessSignature|AccessKey)[ \t]*=[ \t]*)(?:\{((?:[^}\r\n]|}})+)\}|\\"((?:[^"\\\r\n]|\\(?!")){1,})\\"|\\"((?:[^"\\\r\n]|\\(?!")){1,})(?="|$)|"((?:[^"\\\n]|\\.){1,})"|'((?:[^'\\\n]|\\.){1,})'|(\[redacted[^\]]*\]|(?:[^;\r\n'"`\\]|\\\\|\\(?![nrt"]))+))/gi;

function redactConnectionStringPasswords(str) {
  if (!/(?:Password|Pwd|AccountKey|SharedAccessKey|SharedAccessSignature|AccessKey)[ \t]*=/i.test(str)) return str;
  // Maintain O(1) amortized line-bounds cursor so single-line inputs with thousands of segments stay strictly O(n).
  let cachedLineStart = -1;
  let cachedLineEnd = -1;
  let cachedHasConnCtx = false;
  return str.replace(connStringPwdRegex, (_m, prefix, braceVal, escDqVal, escDqUntermVal, dqVal, sqVal, uqVal, offset, fullStr) => {
    // Advance past any leading whitespace/newline in `prefix` so `keyOffset` lands on the actual line of `Pwd=`/`Password=`.
    const keyRel = prefix.search(/[A-Za-z]/);
    const keyOffset = keyRel >= 0 ? offset + keyRel : offset;
    if (keyOffset < cachedLineStart || keyOffset > cachedLineEnd) {
      cachedLineStart = fullStr.lastIndexOf('\n', keyOffset) + 1;
      const nextNl = fullStr.indexOf('\n', keyOffset);
      cachedLineEnd = nextNl < 0 ? fullStr.length : nextNl;
      const lineSlice = fullStr.slice(cachedLineStart, cachedLineEnd);
      cachedHasConnCtx = connStringContextPattern.test(lineSlice) || multiConnKvLinePattern.test(lineSlice);
    }
    if (!cachedHasConnCtx) return _m;
    if (isPrecededByJsDeclaration(fullStr, keyOffset)) return _m;
    if (braceVal !== undefined) {
      if (!braceVal.trim() || safePlaceholderValuePattern.test(braceVal.trim())) return _m;
      return `${prefix}[redacted]`;
    }
    if (escDqVal !== undefined) {
      if (!escDqVal.trim() || safePlaceholderValuePattern.test(escDqVal.trim())) return _m;
      return `${prefix}\\"[redacted]\\"`;
    }
    if (escDqUntermVal !== undefined) {
      if (!escDqUntermVal.trim() || safePlaceholderValuePattern.test(escDqUntermVal.trim())) return _m;
      return `${prefix}\\"[redacted]`;
    }
    if (dqVal !== undefined || sqVal !== undefined) {
      const val = dqVal !== undefined ? dqVal : sqVal;
      const quote = dqVal !== undefined ? '"' : "'";
      if (!val.trim() || safePlaceholderValuePattern.test(val.trim())) return _m;
      return `${prefix}${quote}[redacted]${quote}`;
    }
    if (!uqVal) return _m;
    const trimmedUq = uqVal.trim();
    if (!trimmedUq || safePlaceholderValuePattern.test(trimmedUq)) return _m;
    const trailingWs = uqVal.match(/[ \t]*$/)?.[0] || '';
    return `${prefix}[redacted]${trailingWs}`;
  });
}

const cookieHeaderRegex = /(?:\b|(?<=\\[nrt]))((?:Set-)?Cookie[ \t]*:[ \t]*)([^\r\n]+)/gi;

function findUnescapedChar(str, targetChar) {
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '\\') {
      i++;
      continue;
    }
    if (str[i] === targetChar) return i;
  }
  return -1;
}

function findClosingSingleEscapedQuoteOrNewline(str) {
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '\\') {
      let bs = 0;
      const start = i;
      while (i < str.length && str[i] === '\\') {
        bs++;
        i++;
      }
      if (i < str.length && bs === 1 && (str[i] === '"' || str[i] === 'n' || str[i] === 'r')) {
        return start;
      }
      continue;
    }
    if (str[i] === '"') return i;
  }
  return -1;
}

function redactCookieHeaders(str) {
  if (!/cookie[ \t]*:/i.test(str)) return str;
  cookieHeaderRegex.lastIndex = 0;
  let out = '';
  let lastPos = 0;
  let m;
  while ((m = cookieHeaderRegex.exec(str)) !== null) {
    const offset = m.index;
    const prefix = m[1];
    const rest = m[2];
    const isSetCookie = /^set-/i.test(prefix);
    const opener = offset > 0 ? str[offset - 1] : '';
    const isEscapedDoubleOpener = opener === '"' && offset > 1 && str[offset - 2] === '\\';
    let cookiePart = rest;
    let consumedEnd = offset + m[0].length;
    if (isEscapedDoubleOpener) {
      // Only stop at a single-escaped `\"` (1 backslash) or `\n`, NOT `\\\"` (3 backslashes = nested quoted cookie value).
      const cut = findClosingSingleEscapedQuoteOrNewline(rest);
      if (cut >= 0) {
        cookiePart = rest.slice(0, cut);
        consumedEnd = offset + prefix.length + cut;
      }
    } else if (opener === '"' || opener === "'") {
      // Skip backslash-escaped quotes (`\"`) inside JSON string values so `Set-Cookie: sid=\"SECRET\"; Path=/` stays intact!
      const closeIdx = findUnescapedChar(rest, opener);
      if (closeIdx >= 0) {
        cookiePart = rest.slice(0, closeIdx);
        consumedEnd = offset + prefix.length + closeIdx;
      }
    } else if (getQuoteStateAt(str, offset).inDouble) {
      // Cookie header inside a JSON double-quoted string (e.g. `{"content":"request Cookie: sid=SECRET"}` or
      // `{"content":"Authorization: Bearer X\r\nCookie: sid=SECRET"}`): stop before the closing unescaped `"` or `\r`/`\n`.
      let cut = findUnescapedChar(rest, '"');
      for (let k = 0; k < rest.length && (cut < 0 || k < cut); k++) {
        if (rest[k] === '\\' && k + 1 < rest.length) {
          if (rest[k + 1] === 'r' || rest[k + 1] === 'n') {
            cut = k;
            break;
          }
          k++;
        }
      }
      if (cut >= 0) {
        cookiePart = rest.slice(0, cut);
        consumedEnd = offset + prefix.length + cut;
      }
    }
    if (!cookiePart.includes('=')) {
      cookieHeaderRegex.lastIndex = Math.max(offset + prefix.length, consumedEnd);
      continue;
    }
    out += str.slice(lastPos, offset) + prefix + redactCookieList(cookiePart, isSetCookie);
    lastPos = consumedEnd;
    cookieHeaderRegex.lastIndex = consumedEnd;
  }
  return lastPos === 0 ? str : out + str.slice(lastPos);
}

function shouldSkipQuotedSecret(key, trimmed) {
  if (!trimmed || safePlaceholderValuePattern.test(trimmed)) return true;
  if (nonSecretTokenKeyPattern.test(key) || nonSecretPassKeyPattern.test(key)) return true;
  if (barePwdKeyNamePattern.test(key) && /^(?:\.{0,2}\/|~\/|[A-Za-z]:\\)/.test(trimmed)) return true;
  if (bareAuthKeyNamePattern.test(key) && (safeAuthModeValuePattern.test(trimmed) || trimmed.length < 4)) return true;
  const isPasswordKey = passwordKeyNamePattern.test(key);
  if (!isPasswordKey && trimmed.length < 3) return true;
  if (bareTokenKeyNamePattern.test(key) && knownTokenEnumSet.has(trimmed)) return true;
  return false;
}

function redactQuotedAssignments(str) {
  if (!str.includes('"') && !str.includes("'")) return str;
  // Incremental O(n) quote-state cursor so closing quotes of ordinary source strings (`const prompt = "Password: ";`)
  // are skipped cleanly AND `lastIndex` rewinds right past the closing quote so subsequent secrets on the same line
  // (`const password = "SECRET";`) are NEVER skipped.
  let cursor = 0;
  let inSingle = false;
  let inDouble = false;
  let inSingleInDouble = false;
  let escaped = false;
  const advanceQuoteStateTo = target => {
    while (cursor < target) {
      const ch = str[cursor++];
      if (ch === '\n' || ch === '\r') {
        inSingle = false;
        inDouble = false;
        inSingleInDouble = false;
        escaped = false;
        continue;
      }
      if (escaped) {
        if (inDouble && (ch === 'n' || ch === 'r')) inSingleInDouble = false;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === "'") {
        if (inDouble) {
          if (!inSingleInDouble && isContractionApostrophe(str, cursor - 1)) continue;
          inSingleInDouble = !inSingleInDouble;
        } else {
          if (!inSingle && isContractionApostrophe(str, cursor - 1)) continue;
          inSingle = !inSingle;
        }
      } else if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        inSingleInDouble = false;
      }
    }
  };

  quotedAssignmentRegex.lastIndex = 0;
  let out = '';
  let lastPos = 0;
  let m;
  while ((m = quotedAssignmentRegex.exec(str)) !== null) {
    const offset = m.index;
    const prefix = m[1];
    const key = String(m[2] || '');
    const dqVal = m[3];
    const sqVal = m[4];
    const val = dqVal !== undefined ? dqVal : sqVal;
    const quote = dqVal !== undefined ? '"' : "'";
    const quoteOffset = offset + prefix.length;
    advanceQuoteStateTo(quoteOffset);
    const isClosing = quote === '"' ? inDouble : (inDouble ? inSingleInDouble : inSingle);
    if (isClosing) {
      // Rewind immediately past this closing quote so any real secret right after it is still matched!
      quotedAssignmentRegex.lastIndex = quoteOffset + 1;
      continue;
    }
    // Preserve JS/TS ternary pluralization expressions like `count === 1 ? 'token' : 'tokens'`
    if (bareTokenKeyNamePattern.test(key) && (prefix.startsWith("'") || prefix.startsWith('"')) && prefix.includes(':')) {
      let ti = offset - 1;
      let isTernary = false;
      while (ti >= 0 && str[ti] !== '\n' && str[ti] !== '\r' && str[ti] !== '{' && str[ti] !== ',' && str[ti] !== ';') {
        if (str[ti] === '?') {
          isTernary = true;
          break;
        }
        ti--;
      }
      if (isTernary) continue;
    }
    if (shouldSkipQuotedSecret(key, val.trim())) continue;
    out += str.slice(lastPos, offset) + `${prefix}${quote}[redacted]${quote}`;
    lastPos = offset + m[0].length;
  }
  const pass1 = lastPos === 0 ? str : out + str.slice(lastPos);

  // Now handle unterminated quoted secret strings at end-of-line/end-of-string (`{"password":"hunter2`).
  return pass1.replace(unterminatedQuotedAssignmentRegex, (_m, prefix, rawKey, dqVal, sqVal, offset, fullStr) => {
    const key = String(rawKey || '');
    const val = dqVal !== undefined ? dqVal : sqVal;
    const quote = dqVal !== undefined ? '"' : "'";
    const state = getQuoteStateAt(fullStr, offset + prefix.length);
    const isClosing = quote === '"' ? state.inDouble : (state.inDouble ? state.inSingleInDouble : state.inSingle);
    if (isClosing) return _m;
    // Never let an unterminated single-quoted match inside a double-quoted JSON string consume the closing JSON `"`.
    if (quote === "'" && state.inDouble) {
      const jsonCloseIdx = findUnescapedChar(val, '"');
      if (jsonCloseIdx >= 0) {
        const inner = val.slice(0, jsonCloseIdx);
        if (shouldSkipQuotedSecret(key, inner.trim())) return _m;
        return `${prefix}'[redacted]${val.slice(jsonCloseIdx)}`;
      }
    }
    if (shouldSkipQuotedSecret(key, val.trim())) return _m;
    return `${prefix}${quote}[redacted]`;
  });
}

function redactEscapedQuotedAssignments(str) {
  if (!str.includes('\\"')) return str;
  // Incremental O(n) escaped-double-quote parity cursor: resets at real newlines AND unescaped JSON `"` boundaries
  // so `const prompt = \"Password: \";\nTOKEN=\"SECRETACCESSVALUE\"` skips the closing `\"` of `"Password: "`,
  // rewinds `lastIndex` right past it, and still redacts `TOKEN=\"[redacted]\"` cleanly!
  let cursor = 0;
  let escParity = 0;
  let inSingle = false;
  const advanceEscStateTo = target => {
    while (cursor < target) {
      const ch = str[cursor];
      if (ch === '\n' || ch === '\r') {
        escParity = 0;
        inSingle = false;
        cursor++;
        continue;
      }
      if (ch === '\\' && cursor + 1 < target) {
        const next = str[cursor + 1];
        if (next === 'n' || next === 'r') {
          escParity = 0;
          inSingle = false;
        } else if (next === '"' && !inSingle) {
          escParity ^= 1;
        }
        cursor += 2;
        continue;
      }
      if (ch === '"') {
        escParity = 0;
        inSingle = false;
      } else if (ch === "'" && escParity === 0) {
        if (!inSingle && isContractionApostrophe(str, cursor)) {
          cursor++;
          continue;
        }
        inSingle = !inSingle;
      }
      cursor++;
    }
  };

  escapedQuotedAssignmentRegex.lastIndex = 0;
  let out = '';
  let lastPos = 0;
  let m;
  while ((m = escapedQuotedAssignmentRegex.exec(str)) !== null) {
    const offset = m.index;
    const prefix = m[1];
    const key = String(m[2] || '');
    const val = String(m[3] || '');
    const escQuoteOffset = offset + prefix.length;
    advanceEscStateTo(escQuoteOffset);
    if (escParity === 1) {
      escapedQuotedAssignmentRegex.lastIndex = escQuoteOffset + 2;
      continue;
    }
    if (shouldSkipQuotedSecret(key, val.trim())) continue;
    out += str.slice(lastPos, offset) + `${prefix}\\"[redacted]\\"`;
    lastPos = offset + m[0].length;
  }
  const pass1 = lastPos === 0 ? str : out + str.slice(lastPos);

  // Now handle unterminated JSON-escaped secrets inside truncated rawArgs (`{"content":"TOKEN=\"SECRETACCESSVALUE`).
  return pass1.replace(escapedUnterminatedQuotedAssignmentRegex, (_m, prefix, rawKey, val, offset, fullStr) => {
    const key = String(rawKey || '');
    if (isClosingEscapedDoubleQuoteOnLine(fullStr, offset + prefix.length)) return _m;
    if (shouldSkipQuotedSecret(key, String(val || '').trim())) return _m;
    return `${prefix}\\"[redacted]`;
  });
}

const secretPatterns = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted-private-key]'],
  [/AIza[0-9A-Za-z_-]{35}/g, '[redacted]'],
  [/gh[pousr]_[0-9A-Za-z]{36}/g, '[redacted]'],
  [/github_pat_[0-9A-Za-z_]{20,}/g, '[redacted]'],
  [/(?:AKIA|ASIA)[0-9A-Z]{16}/g, '[redacted]'],
  [/hf_[A-Za-z0-9]{20,}/g, '[redacted]'],
  [/xox[baprs]-[0-9A-Za-z-]{10,}/g, '[redacted]'],
  [/(?:sk|rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}/g, '[redacted]'],
  [/sk-(?:proj-|ant-|or-v1-)?[0-9A-Za-z_-]{20,}/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[redacted]'],
  // HTTP Authorization / Proxy-Authorization headers (Bearer, Basic, Digest, Token, ApiKey)
  [/(?:\b|(?<=\\[nrt]))((?:Proxy-)?Authorization["']?[ \t]*[:=][ \t]*["']?(?:Bearer|Basic|Digest|Token|ApiKey)[ \t]+)(\[redacted[^\]]*\]|(?:[^\s"'`,;}\]\\]|\\\\|\\(?![nrt"]))+)/gi, (_m, prefix, cred) =>
    (cred.length < 4 || safePlaceholderValuePattern.test(cred)) ? _m : `${prefix}[redacted]`],
  // Standalone Bearer tokens
  [/(?:\b|(?<=\\[nrt]))(Bearer[ \t]+)(\[redacted[^\]]*\]|[A-Za-z0-9._~+/=-]{12,})/gi, (_m, prefix, cred) =>
    safePlaceholderValuePattern.test(cred) ? _m : `${prefix}[redacted]`],
  // Standalone HTTP Basic base64 credentials (strict canonical base64 decoding to user:pass so prose like "Basic authentication" is preserved)
  [/(?:\b|(?<=\\[nrt]))(Basic[ \t]+)(\[redacted[^\]]*\]|[A-Za-z0-9+/=]{4,})/gi, (_m, prefix, cred) =>
    (safePlaceholderValuePattern.test(cred) || !isLikelyBasicAuthBase64(cred)) ? _m : `${prefix}[redacted]`],
  [/(?:\b|(?<=\\[nrt]))(x-(?:goog-)?api-key[ \t]*[:=][ \t]*)(["']?)(\[redacted[^\]]*\]|(?:[^\s'"`,;}\]\\]|\\\\|\\(?![nrt"]))+)(?=\2)/gi, (_m, prefix, quote, cred) =>
    (cred.length < 4 || safePlaceholderValuePattern.test(cred)) ? _m : `${prefix}${quote}[redacted]`],
  [/\b\d{6,14}:[A-Za-z0-9_-]{30,}\b/g, '[redacted]'],
  // Credentials embedded in URLs (e.g. postgres://user:<pass>@host/db, redis://:<pass>@host, jdbc:oracle:thin:user/<pass>@host:1521:orcl).
  // Separate unquoted vs quoted matchers so unquoted URLs NEVER cross whitespace across multiple URLs on one line,
  // while quoted URLs safely support passwords containing spaces or opposite-type quotes.
  [/(?:\b|(?<=\\[nrt]))([a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/[^:/\s@'"`]*:)([^@\s'"`]+)(@[A-Za-z0-9._-]+)/g, (_m, prefix, secret, at) =>
    safePlaceholderValuePattern.test(secret) ? _m : `${prefix}[redacted]${at}`],
  [/(?:\b|(?<=\\[nrt]))(jdbc:[a-z0-9+.:-]+:[^:/@\s'"`]+\/)([^@\s'"`]+)(@[A-Za-z0-9._-]+)/gi, (_m, prefix, secret, at) =>
    safePlaceholderValuePattern.test(secret) ? _m : `${prefix}[redacted]${at}`],
  [/(")((?:[a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/[^:/\s@'"`]*:|jdbc:[a-z0-9+.:-]+:[^:/@\s'"`]+\/))((?:[^@"\r\n\\]|\\\\|\\(?!"))+)(@[A-Za-z0-9._-]+)/gi, (_m, q, prefix, secret, at) =>
    safePlaceholderValuePattern.test(secret) ? _m : `${q}${prefix}[redacted]${at}`],
  [/(')((?:[a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/[^:/\s@'"`]*:|jdbc:[a-z0-9+.:-]+:[^:/@\s'"`]+\/))((?:[^@'\r\n\\]|\\\\|\\(?!'))+)(@[A-Za-z0-9._-]+)/gi, (_m, q, prefix, secret, at) =>
    safePlaceholderValuePattern.test(secret) ? _m : `${q}${prefix}[redacted]${at}`],
];

const unquotedAssignmentHandler = (_m, prefix, rawKey, sepPart, val, offset, fullStr) => {
  const key = String(rawKey || '');
  if (nonSecretTokenKeyPattern.test(key) || nonSecretPassKeyPattern.test(key)) return _m;
  if (safePlaceholderValuePattern.test(val)) return _m;
  // Preserve HTTP Authorization scheme keywords (`Authorization: Bearer [redacted]`, `Authorization: Basic [redacted]`)
  // and let the dedicated HTTP Cookie/Set-Cookie header parser handle multi-cookie headers.
  if (/^(?:proxy-)?authorization$/i.test(key) && /^(?:bearer|basic|digest|token|apikey)$/i.test(val)) return _m;
  if (/^(?:set-)?cookie$/i.test(key) && sepPart.includes(':')) return _m;
  const isPasswordKey = passwordKeyNamePattern.test(key);
  const isBareTokenKey = bareTokenKeyNamePattern.test(key);
  const isBarePwdKey = barePwdKeyNamePattern.test(key);
  const isStrongSecretKey = !isBareTokenKey && !isBarePwdKey && strictSensitiveKeyNamePattern.test(key);
  const isBase64SecretKey = awsOrBase64SecretKeyPattern.test(key) || isPasswordKey;
  const isAllCapsKey = allCapsKeyNamePattern.test(key);
  const hasSpacesAroundEq = /[ \t]+=|=+[ \t]+/.test(sepPart);
  const hasColon = sepPart.includes(':');
  const precededByDecl = isPrecededByJsDeclaration(fullStr, offset);
  const precededByMember = (offset > 0 && fullStr[offset - 1] === '.') ||
    /^(?:this|self|cls|req|res|ctx|cfg|config|opts|options|user|client|state|props|obj|params|args)\./i.test(key);
  const precededByQuerySep = offset > 0 && (fullStr[offset - 1] === '?' || fullStr[offset - 1] === '&');
  let objIdx = offset - 1;
  while (objIdx >= 0 && (fullStr[objIdx] === ' ' || fullStr[objIdx] === '\t')) objIdx--;
  const inObjectLiteral = objIdx >= 0 && (fullStr[objIdx] === '{' || fullStr[objIdx] === ',' || fullStr[objIdx] === ';');
  let nextIdx = offset + _m.length;
  const nextChar = fullStr[nextIdx] || '';
  const hasSemicolon = nextChar === ';';
  while (nextIdx < fullStr.length && (fullStr[nextIdx] === ' ' || fullStr[nextIdx] === '\t')) nextIdx++;
  const nextNonWsChar = fullStr[nextIdx] || '';
  if (looksLikeCodeExpression(val, {
    key,
    isPasswordKey,
    isStrongSecretKey,
    isBareTokenKey,
    isBarePwdKey,
    isBase64SecretKey,
    isAllCapsKey,
    hasSpacesAroundEq,
    hasColon,
    hasSemicolon,
    precededByDecl,
    precededByMember,
    precededByQuerySep,
    inObjectLiteral,
    nextNonWsChar,
  })) {
    return _m;
  }
  if (isPasswordKey || isBarePwdKey) {
    if (isBarePwdKey && val.length < 3) return _m;
    if (hasSpacesAroundEq && !isAllCapsKey && val.length < 2) return _m;
    if (val.length < 1) return _m;
  } else if (isBareTokenKey) {
    if (val.length < 4) return _m;
  } else {
    if (val.length < 4) return _m;
  }
  return `${prefix}[redacted]`;
};

function expandHomePath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function defaultAuditDir(env = process.env) {
  const fromEnv = expandHomePath(env.NEON_AUDIT_DIR);
  return fromEnv ? resolve(fromEnv) : join(homedir(), '.neon', 'audit');
}

function formatTimestampForFilename(date) {
  const pad = n => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
  ].join('-') + '_' + [
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('-') + 'Z';
}

function isDisabledString(value) {
  return /^(?:0|false|no|off|none)$/i.test(String(value).trim());
}

export function resolveAuditTarget({
  auditFlag,
  noAudit = false,
  env = process.env,
  sessionId = randomUUID(),
  now = new Date(),
} = {}) {
  const shortId = sessionId.slice(0, 8);
  const filename = `${formatTimestampForFilename(now)}_${shortId}.jsonl`;

  if (noAudit) return { enabled: false, filePath: null, sessionId };

  if (auditFlag !== undefined) {
    const trimmed = expandHomePath(auditFlag);
    if (!trimmed || isDisabledString(trimmed)) {
      return { enabled: false, filePath: null, sessionId };
    }
    const target = resolve(trimmed);
    const ext = extname(target).toLowerCase();
    const filePath = (ext === '.jsonl' || ext === '.ndjson') ? target : join(target, filename);
    return { enabled: true, filePath, sessionId };
  }

  if (env.NEON_AUDIT !== undefined && isDisabledString(env.NEON_AUDIT)) {
    return { enabled: false, filePath: null, sessionId };
  }

  const envFile = expandHomePath(env.NEON_AUDIT_FILE);
  if (envFile) {
    return { enabled: true, filePath: resolve(envFile), sessionId };
  }

  return { enabled: true, filePath: join(defaultAuditDir(env), filename), sessionId };
}

export function sanitizeSecretText(text, extraRedact = null) {
  let out = String(text);
  if (extraRedact) out = extraRedact(out);
  out = redactConnectionStringPasswords(out);
  out = redactCookieHeaders(out);
  for (const [pattern, replacement] of secretPatterns) {
    out = out.replace(pattern, replacement);
  }
  out = redactQuotedAssignments(out);
  out = redactEscapedQuotedAssignments(out);
  out = out.replace(unquotedAssignmentRegex, unquotedAssignmentHandler);
  return out;
}

function digestPayload(value) {
  const buf = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return {
    omitted: true,
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

export function sanitizeValue(value, extraRedact = null, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeSecretText(value, extraRedact);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (depth > 12) return '[max-depth]';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return digestPayload(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeSecretText(value.message, extraRedact),
      ...(value.code !== undefined && { code: value.code }),
    };
  }
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => sanitizeValue(item, extraRedact, seen, depth + 1));
    }
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      const safeKey = sanitizeSecretText(key, extraRedact);
      if (key === 'inlineData' && entry && typeof entry === 'object' && typeof entry.data === 'string') {
        const rawBytes = Buffer.byteLength(entry.data, 'base64');
        const sha256 = createHash('sha256').update(entry.data, 'base64').digest('hex');
        out[safeKey] = {
          mimeType: typeof entry.mimeType === 'string' ? entry.mimeType : 'application/octet-stream',
          omitted: true,
          bytes: rawBytes,
          sha256,
        };
        continue;
      }
      if (key === 'thoughtSignature' && typeof entry === 'string' && entry.length > 64) {
        out[safeKey] = digestPayload(entry);
        continue;
      }
      if (key === 'thoughtSignatures' && Array.isArray(entry)) {
        out[safeKey] = entry.map(sig =>
          (typeof sig === 'string' && sig.length > 64)
            ? digestPayload(sig)
            : sanitizeValue(sig, extraRedact, seen, depth + 1),
        );
        continue;
      }
      if (bareAuthKeyNamePattern.test(key) && typeof entry === 'string') {
        const schemeMatch = entry.trim().match(/^((?:Bearer|Basic|Digest|Token|ApiKey)[ \t]+)(.+)$/i);
        if (schemeMatch) {
          const [, schemePrefix, cred] = schemeMatch;
          out[safeKey] = safePlaceholderValuePattern.test(cred.trim())
            ? entry
            : `${schemePrefix}[redacted]`;
          continue;
        }
      }
      if (shouldRedactObjectKeyValue(key, entry)) {
        out[safeKey] = '[redacted]';
        continue;
      }
      out[safeKey] = sanitizeValue(entry, extraRedact, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function runGit(workspace, args) {
  return new Promise(resolveOut => {
    execFile('git', args, { cwd: workspace, encoding: 'utf8', timeout: 1500, maxBuffer: 256 * 1024 }, (err, stdout) => {
      if (err) resolveOut(null);
      else resolveOut(stdout.trim());
    });
  });
}

export async function captureEnvironment(workspace, { includeGit = true } = {}) {
  let git = null;
  if (includeGit && workspace) {
    const inside = await runGit(workspace, ['rev-parse', '--is-inside-work-tree']);
    if (inside === 'true') {
      const [branch, commit, porcelain] = await Promise.all([
        runGit(workspace, ['rev-parse', '--abbrev-ref', 'HEAD']),
        runGit(workspace, ['rev-parse', 'HEAD']),
        runGit(workspace, ['status', '--porcelain']),
      ]);
      const dirtyFiles = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;
      git = {
        branch: branch || null,
        commit: commit || null,
        dirty: dirtyFiles > 0,
        dirtyFiles,
      };
    }
  }
  return {
    os: platform(),
    arch: arch(),
    release: release(),
    nodeVersion: process.version,
    shell: '/bin/sh',
    workspace,
    git,
  };
}

function utf8CodePointByteLength(cp) {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function sliceUtf8Prefix(str, maxBytes) {
  if (maxBytes <= 0 || !str) return { text: '', endIndex: 0 };
  let bytes = 0;
  let i = 0;
  while (i < str.length) {
    const cp = str.codePointAt(i);
    const charLen = cp > 0xffff ? 2 : 1;
    const cpBytes = utf8CodePointByteLength(cp);
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    i += charLen;
  }
  return { text: str.slice(0, i), endIndex: i };
}

function sliceUtf8Suffix(str, maxBytes, minStartIndex = 0) {
  if (maxBytes <= 0 || !str || minStartIndex >= str.length) return '';
  let bytes = 0;
  let i = str.length;
  while (i > minStartIndex) {
    let charStart = i - 1;
    if (charStart > minStartIndex) {
      const low = str.charCodeAt(charStart);
      const high = str.charCodeAt(charStart - 1);
      if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) {
        charStart--;
      }
    }
    const cp = str.codePointAt(charStart);
    const cpBytes = utf8CodePointByteLength(cp);
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    i = charStart;
  }
  return str.slice(i);
}

export function truncateAuditStream(text, maxBytes = 65536) {
  const str = String(text ?? '');
  const bytes = Buffer.byteLength(str, 'utf8');
  if (bytes <= maxBytes) {
    return { text: str, bytes, truncated: false };
  }
  const marker = `\n...[audit truncated; total ${bytes} bytes]...\n`;
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  if (maxBytes <= markerBytes) {
    const headOnly = sliceUtf8Prefix(str, maxBytes).text;
    return { text: headOnly, bytes, truncated: true };
  }
  // Keep both the beginning and end within the exact UTF-8 byte budget without overlap.
  const remainingBudget = maxBytes - markerBytes;
  const headBudget = Math.floor(remainingBudget * 0.5);
  const tailBudget = remainingBudget - headBudget;
  const head = sliceUtf8Prefix(str, headBudget);
  const tail = sliceUtf8Suffix(str, tailBudget, head.endIndex);
  const preview = head.text + marker + tail;
  return { text: preview, bytes, truncated: true };
}

function splitLinesForDiff(text) {
  if (text === null || text === undefined || text === '') {
    return { lines: [], noTrailingNewline: false };
  }
  const str = String(text);
  const hasTrailingNewline = str.endsWith('\n');
  const body = hasTrailingNewline ? str.slice(0, -1) : str;
  return {
    lines: body.split('\n'),
    noTrailingNewline: !hasTrailingNewline,
  };
}

function myersDiffLines(a, b, maxD = 1000) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return b.map(line => ({ type: 'insert', line }));
  if (m === 0) return a.map(line => ({ type: 'delete', line }));

  const limit = Math.min(n + m, maxD);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace = [];
  let foundD = -1;

  outer: for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]);
      let x = down ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break outer;
      }
    }
  }

  if (foundD < 0) {
    // Fallback for huge wholesale rewrites: delete middle old, insert middle new.
    return [
      ...a.map(line => ({ type: 'delete', line })),
      ...b.map(line => ({ type: 'insert', line })),
    ];
  }

  const ops = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d];
    const k = x - y;
    const prevK = (k === -d || (k !== d && prevV[k - 1 + d] < prevV[k + 1 + d])) ? k + 1 : k - 1;
    const prevX = prevV[prevK + d];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: 'equal', line: a[x - 1] });
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push({ type: 'insert', line: b[y - 1] });
      y--;
    } else {
      ops.push({ type: 'delete', line: a[x - 1] });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ type: 'equal', line: a[x - 1] });
    x--;
    y--;
  }
  ops.reverse();
  return ops;
}

export function createUnifiedDiff(beforeText, afterText, { path = 'file', context = 3, maxBytes = 65536 } = {}) {
  const safePath = String(path || 'file');
  const beforeMissing = beforeText === null || beforeText === undefined;
  const afterMissing = afterText === null || afterText === undefined;

  if (beforeMissing && afterMissing) {
    return { diff: '', bytes: 0, truncated: false, additions: 0, deletions: 0 };
  }
  if (!beforeMissing && !afterMissing && beforeText === afterText) {
    return { diff: '', bytes: 0, truncated: false, additions: 0, deletions: 0 };
  }

  const a = splitLinesForDiff(beforeMissing ? '' : beforeText);
  const b = splitLinesForDiff(afterMissing ? '' : afterText);

  if (beforeMissing) {
    const out = ['--- /dev/null', `+++ b/${safePath}`];
    if (b.lines.length > 0) {
      out.push(`@@ -0,0 +1,${b.lines.length} @@`);
      for (const line of b.lines) out.push(`+${line}`);
      if (b.noTrailingNewline) out.push('\\ No newline at end of file');
    }
    const raw = out.join('\n') + '\n';
    const bounded = truncateAuditStream(raw, maxBytes);
    const emittedBytes = Buffer.byteLength(bounded.text, 'utf8');
    return { diff: bounded.text, bytes: emittedBytes, rawBytes: bounded.bytes, truncated: bounded.truncated, additions: b.lines.length, deletions: 0 };
  }

  if (afterMissing) {
    const out = [`--- a/${safePath}`, '+++ /dev/null'];
    if (a.lines.length > 0) {
      out.push(`@@ -1,${a.lines.length} +0,0 @@`);
      for (const line of a.lines) out.push(`-${line}`);
      if (a.noTrailingNewline) out.push('\\ No newline at end of file');
    }
    const raw = out.join('\n') + '\n';
    const bounded = truncateAuditStream(raw, maxBytes);
    const emittedBytes = Buffer.byteLength(bounded.text, 'utf8');
    return { diff: bounded.text, bytes: emittedBytes, rawBytes: bounded.bytes, truncated: bounded.truncated, additions: 0, deletions: a.lines.length };
  }

  const aLen = a.lines.length;
  const bLen = b.lines.length;
  const nlDiffers = a.noTrailingNewline !== b.noTrailingNewline;
  const maxPrefix = nlDiffers ? Math.max(0, Math.min(aLen, bLen) - 1) : Math.min(aLen, bLen);
  let prefix = 0;
  while (prefix < maxPrefix && a.lines[prefix] === b.lines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  if (!nlDiffers) {
    const maxSuffix = Math.min(aLen - prefix, bLen - prefix);
    while (suffix < maxSuffix && a.lines[aLen - 1 - suffix] === b.lines[bLen - 1 - suffix]) {
      suffix++;
    }
  }

  const midOps = myersDiffLines(
    a.lines.slice(prefix, aLen - suffix),
    b.lines.slice(prefix, bLen - suffix),
  );

  // Build indexed ops with 1-based line coordinates.
  const fullOps = [];
  let aLine = 1;
  let bLine = 1;
  for (let i = 0; i < prefix; i++) {
    fullOps.push({ type: 'equal', line: a.lines[i], aLine: aLine++, bLine: bLine++ });
  }
  for (const op of midOps) {
    if (op.type === 'equal') {
      fullOps.push({ type: 'equal', line: op.line, aLine: aLine++, bLine: bLine++ });
    } else if (op.type === 'delete') {
      fullOps.push({ type: 'delete', line: op.line, aLine: aLine++, bLine });
    } else {
      fullOps.push({ type: 'insert', line: op.line, aLine, bLine: bLine++ });
    }
  }
  for (let i = aLen - suffix; i < aLen; i++) {
    fullOps.push({ type: 'equal', line: a.lines[i], aLine: aLine++, bLine: bLine++ });
  }

  // Any equal op whose EOF newline status differs between a and b (e.g. "a" -> "a\nb\n",
  // "a\nb\n" -> "a", or "a" -> "a\nb") is NOT equal in unified diff semantics — split it
  // into delete+insert so `\ No newline at end of file` is emitted accurately.
  const normalizedOps = [];
  for (const op of fullOps) {
    if (op.type === 'equal') {
      const aNoNl = op.aLine === aLen && a.noTrailingNewline;
      const bNoNl = op.bLine === bLen && b.noTrailingNewline;
      if (aNoNl !== bNoNl) {
        normalizedOps.push({ type: 'delete', line: op.line, aLine: op.aLine, bLine: op.bLine });
        normalizedOps.push({ type: 'insert', line: op.line, aLine: op.aLine + 1, bLine: op.bLine });
        continue;
      }
    }
    normalizedOps.push(op);
  }
  for (let i = 0; i < normalizedOps.length; ) {
    if (normalizedOps[i].type === 'equal') { i++; continue; }
    let j = i;
    while (j < normalizedOps.length && normalizedOps[j].type !== 'equal') j++;
    const dels = [];
    const ins = [];
    for (let k = i; k < j; k++) {
      if (normalizedOps[k].type === 'delete') dels.push(normalizedOps[k]);
      else ins.push(normalizedOps[k]);
    }
    const ordered = [...dels, ...ins];
    for (let k = 0; k < ordered.length; k++) normalizedOps[i + k] = ordered[k];
    i = j;
  }

  // Locate changed op ranges and group into unified diff hunks.
  const changeIndices = [];
  let additions = 0;
  let deletions = 0;
  for (let i = 0; i < normalizedOps.length; i++) {
    if (normalizedOps[i].type === 'insert') { additions++; changeIndices.push(i); }
    else if (normalizedOps[i].type === 'delete') { deletions++; changeIndices.push(i); }
  }
  if (!changeIndices.length) {
    return { diff: '', bytes: 0, truncated: false, additions: 0, deletions: 0 };
  }

  const hunks = [];
  let start = Math.max(0, changeIndices[0] - context);
  let end = Math.min(normalizedOps.length - 1, changeIndices[0] + context);
  for (let idx = 1; idx < changeIndices.length; idx++) {
    const nextStart = Math.max(0, changeIndices[idx] - context);
    const nextEnd = Math.min(normalizedOps.length - 1, changeIndices[idx] + context);
    if (nextStart <= end + 1) {
      end = Math.max(end, nextEnd);
    } else {
      hunks.push([start, end]);
      start = nextStart;
      end = nextEnd;
    }
  }
  hunks.push([start, end]);

  const out = [`--- a/${safePath}`, `+++ b/${safePath}`];
  for (const [hStart, hEnd] of hunks) {
    const slice = normalizedOps.slice(hStart, hEnd + 1);
    const aCount = slice.filter(o => o.type !== 'insert').length;
    const bCount = slice.filter(o => o.type !== 'delete').length;
    const firstA = slice.find(o => o.type !== 'insert') || slice[0];
    const firstB = slice.find(o => o.type !== 'delete') || slice[0];
    const aStartLine = aCount === 0 ? Math.max(0, firstA.aLine - 1) : firstA.aLine;
    const bStartLine = bCount === 0 ? Math.max(0, firstB.bLine - 1) : firstB.bLine;
    out.push(`@@ -${aStartLine},${aCount} +${bStartLine},${bCount} @@`);
    for (const op of slice) {
      if (op.type === 'equal') {
        out.push(` ${op.line}`);
        if (op.aLine === aLen && a.noTrailingNewline && b.noTrailingNewline) {
          out.push('\\ No newline at end of file');
        }
      } else if (op.type === 'delete') {
        out.push(`-${op.line}`);
        if (op.aLine === aLen && a.noTrailingNewline) {
          out.push('\\ No newline at end of file');
        }
      } else {
        out.push(`+${op.line}`);
        if (op.bLine === bLen && b.noTrailingNewline) {
          out.push('\\ No newline at end of file');
        }
      }
    }
  }

  const raw = out.join('\n') + '\n';
  const bounded = truncateAuditStream(raw, maxBytes);
  const emittedBytes = Buffer.byteLength(bounded.text, 'utf8');
  return {
    diff: bounded.text,
    bytes: emittedBytes,
    rawBytes: bounded.bytes,
    truncated: bounded.truncated,
    additions,
    deletions,
  };
}

function runGitRaw(workspace, args, { maxBuffer = 4 * 1024 * 1024, timeout = 3000, encoding = 'utf8' } = {}) {
  return new Promise(resolveOut => {
    execFile('git', args, { cwd: workspace, encoding, timeout, maxBuffer }, (err, stdout) => {
      if (err) resolveOut(null);
      else resolveOut(stdout);
    });
  });
}

function decodeBufferSnapshot(buf, { maxTextBytes = 256 * 1024, redactContent = false } = {}) {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  if (redactContent) {
    return { exists: true, bytes: buf.length, sha256, binary: false, text: null, redacted: true, tooLarge: false };
  }
  if (buf.includes(0)) {
    return { exists: true, bytes: buf.length, sha256, binary: true, text: null, redacted: false, tooLarge: false };
  }
  if (buf.length > maxTextBytes) {
    return { exists: true, bytes: buf.length, sha256, binary: false, text: null, redacted: false, tooLarge: true };
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { exists: true, bytes: buf.length, sha256, binary: false, text, redacted: false, tooLarge: false };
  } catch {
    return { exists: true, bytes: buf.length, sha256, binary: true, text: null, redacted: false, tooLarge: false };
  }
}

async function readFileSnapshot(absPath, {
  maxTextBytes = 256 * 1024,
  maxHashBytes = 8 * 1024 * 1024,
  redactContent = false,
  cached = null,
  workspaceReal = null,
} = {}) {
  let linfo;
  try {
    linfo = await lstat(absPath);
  } catch {
    return { exists: false };
  }
  if (linfo.isSymbolicLink()) {
    let target = '';
    try {
      target = await readlink(absPath);
    } catch {}
    const buf = Buffer.from(target, 'utf8');
    return {
      exists: true,
      symlink: true,
      target,
      bytes: buf.length,
      mtimeMs: linfo.mtimeMs,
      sha256: createHash('sha256').update(buf).digest('hex'),
      binary: false,
      text: null,
      redacted: true,
      tooLarge: false,
    };
  }
  if (!linfo.isFile()) return { exists: false };

  let effectiveRedact = Boolean(redactContent);
  if (workspaceReal) {
    try {
      const real = await realpath(absPath);
      const relFromWs = relative(workspaceReal, real);
      if (!relFromWs || relFromWs === '..' || relFromWs.startsWith('..' + sep) || isAbsolute(relFromWs)) {
        return {
          exists: true,
          bytes: linfo.size,
          mtimeMs: linfo.mtimeMs,
          sha256: null,
          binary: false,
          text: null,
          redacted: true,
          tooLarge: false,
        };
      }
      if (protectedPath(relFromWs.split(sep).join('/'))) {
        effectiveRedact = true;
      }
    } catch {
      return { exists: false };
    }
  }

  if (
    cached?.exists &&
    !cached.symlink &&
    cached.bytes === linfo.size &&
    cached.mtimeMs === linfo.mtimeMs &&
    Boolean(cached.redacted) === effectiveRedact
  ) {
    return cached;
  }
  if (linfo.size > maxHashBytes) {
    return { exists: true, bytes: linfo.size, mtimeMs: linfo.mtimeMs, sha256: null, binary: false, text: null, redacted: effectiveRedact, tooLarge: true };
  }
  try {
    const buf = await readFile(absPath);
    const decoded = decodeBufferSnapshot(buf, { maxTextBytes, redactContent: effectiveRedact });
    decoded.mtimeMs = linfo.mtimeMs;
    return decoded;
  } catch {
    return { exists: false };
  }
}

async function runConcurrent(items, concurrency, worker) {
  if (!items.length) return;
  let next = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, async () => {
    while (next < items.length) {
      const idx = next++;
      await worker(items[idx], idx);
    }
  }));
}

const gitRepoRootCache = new Map();

async function resolveGitRepoRoot(workspaceReal) {
  if (gitRepoRootCache.has(workspaceReal)) {
    return gitRepoRootCache.get(workspaceReal);
  }
  const topLevelRaw = await runGit(workspaceReal, ['rev-parse', '--show-toplevel']);
  if (!topLevelRaw) return null;
  let result = null;
  try {
    result = await realpath(topLevelRaw);
  } catch {
    result = resolve(topLevelRaw);
  }
  if (gitRepoRootCache.size >= 64) {
    const firstKey = gitRepoRootCache.keys().next().value;
    if (firstKey !== undefined) gitRepoRootCache.delete(firstKey);
  }
  gitRepoRootCache.set(workspaceReal, result);
  return result;
}

function sliceAfterSpaces(str, count) {
  let pos = 0;
  for (let i = 0; i < count; i++) {
    const idx = str.indexOf(' ', pos);
    if (idx === -1) return '';
    pos = idx + 1;
  }
  return str.slice(pos);
}

function parseGitPorcelainV2Z(raw) {
  let branch = null;
  let commit = null;
  const entries = [];
  if (!raw) return { branch, commit, entries };
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith('# branch.oid ')) {
      const oid = token.slice('# branch.oid '.length).trim();
      commit = oid && oid !== '(initial)' ? oid : null;
      continue;
    }
    if (token.startsWith('# branch.head ')) {
      const head = token.slice('# branch.head '.length).trim();
      branch = head === '(detached)' ? 'HEAD' : (head || null);
      continue;
    }
    if (token.startsWith('# ')) continue;
    if (token.startsWith('? ')) {
      const path = token.slice(2);
      if (path) entries.push({ path, origPath: null, indexStatus: '?', worktreeStatus: '?' });
      continue;
    }
    if (token.startsWith('1 ') && token.length >= 5) {
      const indexStatus = token[2] === '.' ? ' ' : token[2];
      const worktreeStatus = token[3] === '.' ? ' ' : token[3];
      const path = sliceAfterSpaces(token, 8);
      if (path) entries.push({ path, origPath: null, indexStatus, worktreeStatus });
      continue;
    }
    if (token.startsWith('2 ') && token.length >= 5) {
      const indexStatus = token[2] === '.' ? ' ' : token[2];
      const worktreeStatus = token[3] === '.' ? ' ' : token[3];
      const path = sliceAfterSpaces(token, 9);
      const origPath = tokens[++i] || null;
      if (path) entries.push({ path, origPath, indexStatus, worktreeStatus });
      continue;
    }
    if (token.startsWith('u ') && token.length >= 5) {
      const indexStatus = token[2] === '.' ? ' ' : token[2];
      const worktreeStatus = token[3] === '.' ? ' ' : token[3];
      const path = sliceAfterSpaces(token, 10);
      if (path) entries.push({ path, origPath: null, indexStatus, worktreeStatus });
    }
  }
  return { branch, commit, entries };
}

async function readGitBlobSnapshot(repoRoot, commit, repoRelPath, options = {}) {
  if (!commit) return { exists: false };
  const buf = await runGitRaw(repoRoot, ['show', `${commit}:${repoRelPath}`], {
    encoding: 'buffer',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 3000,
  });
  if (!buf) return { exists: false };
  return decodeBufferSnapshot(buf, options);
}

function parseGitPorcelainZ(raw) {
  if (!raw) return [];
  const entries = [];
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const indexStatus = token[0];
    const worktreeStatus = token[1];
    const path = token.slice(3);
    let origPath = null;
    if (indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C') {
      origPath = tokens[++i] || null;
    }
    entries.push({ path, origPath, indexStatus, worktreeStatus });
  }
  return entries;
}

function toWorkspaceRelPath(workspaceReal, repoRootReal, repoRelPath) {
  const abs = resolve(repoRootReal, repoRelPath);
  const rel = relative(workspaceReal, abs);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return null;
  return rel.split(sep).join('/');
}

function buildFileChangeEntry({
  wsRelPath,
  change,
  beforeState,
  afterState,
  isProtected,
  remainingDiffBudget,
  maxDiffBytesPerFile,
  indexStatus = null,
  worktreeStatus = null,
}) {
  const binary = Boolean(beforeState?.binary || afterState?.binary);
  const tooLarge = Boolean(beforeState?.tooLarge || afterState?.tooLarge);
  const redacted = Boolean(isProtected || beforeState?.redacted || afterState?.redacted);
  const incompleteSnapshot = Boolean(
    change === 'modified' &&
    (!beforeState?.sha256 || !afterState?.sha256),
  );

  let diff = null;
  let diffBytes = 0;
  let diffTruncated = false;
  let additions = null;
  let deletions = null;

  if (!redacted && !binary && !tooLarge) {
    const canDiff =
      (change === 'added' && typeof afterState?.text === 'string') ||
      (change === 'deleted' && typeof beforeState?.text === 'string') ||
      (change === 'modified' && typeof beforeState?.text === 'string' && typeof afterState?.text === 'string');
    if (canDiff) {
      if (remainingDiffBudget <= 0) {
        diffTruncated = true;
      } else {
        const limit = Math.min(maxDiffBytesPerFile, remainingDiffBudget);
        const computed = createUnifiedDiff(
          change === 'added' ? null : beforeState.text,
          change === 'deleted' ? null : afterState.text,
          { path: wsRelPath, maxBytes: limit },
        );
        diff = computed.diff;
        diffBytes = Buffer.byteLength(computed.diff, 'utf8');
        diffTruncated = computed.truncated;
        additions = computed.additions;
        deletions = computed.deletions;
      }
    }
  }

  return {
    entry: {
      path: wsRelPath,
      change,
      ...(indexStatus !== null ? { indexStatus } : {}),
      ...(worktreeStatus !== null ? { worktreeStatus } : {}),
      beforeSha256: beforeState?.exists ? (beforeState.sha256 ?? null) : null,
      afterSha256: afterState?.exists ? (afterState.sha256 ?? null) : null,
      beforeBytes: beforeState?.exists ? (beforeState.bytes ?? null) : null,
      afterBytes: afterState?.exists ? (afterState.bytes ?? null) : null,
      binary,
      ...(redacted ? { redacted: true } : {}),
      ...(tooLarge ? { tooLarge: true } : {}),
      ...(incompleteSnapshot ? { incompleteSnapshot: true } : {}),
      ...(additions !== null ? { additions } : {}),
      ...(deletions !== null ? { deletions } : {}),
      diff,
      diffTruncated,
    },
    diffBytes,
    diffTruncated,
  };
}

export async function captureWorkspaceSnapshot(workspace, {
  maxTrackedFiles = 500,
  maxFsFiles = 2000,
  maxTextBytes = 256 * 1024,
  previousSnapshot = null,
} = {}) {
  if (!workspace) return null;
  let workspaceReal;
  try {
    workspaceReal = await realpath(workspace);
  } catch {
    return null;
  }

  let repoRootReal = previousSnapshot?.mode === 'git' && previousSnapshot.workspaceReal === workspaceReal
    ? previousSnapshot.repoRootReal
    : await resolveGitRepoRoot(workspaceReal);

  if (repoRootReal) {
    const porcelainV2 = await runGitRaw(workspaceReal, ['status', '--porcelain=v2', '--branch', '-z', '-uall', '--', '.']);
    if (porcelainV2 === null) {
      // Cached repo root may no longer be valid; clear cache and fall back.
      gitRepoRootCache.delete(workspaceReal);
      repoRootReal = null;
    } else {
      const { branch, commit, entries: parsed } = parseGitPorcelainV2Z(porcelainV2);
      const prevFiles = previousSnapshot?.mode === 'git' ? previousSnapshot.files : null;
      const tasks = [];
      const seenPaths = new Set();
      let truncated = false;

      for (const item of parsed) {
        if (seenPaths.size >= maxTrackedFiles) {
          truncated = true;
          break;
        }
        const wsRelPath = toWorkspaceRelPath(workspaceReal, repoRootReal, item.path);
        if (wsRelPath && !seenPaths.has(item.path)) {
          seenPaths.add(item.path);
          tasks.push({
            repoRelPath: item.path,
            wsRelPath,
            indexStatus: item.indexStatus,
            worktreeStatus: item.worktreeStatus,
            origPath: item.origPath,
          });
        }
        if (item.origPath && !seenPaths.has(item.origPath) && seenPaths.size < maxTrackedFiles) {
          const origWsRel = toWorkspaceRelPath(workspaceReal, repoRootReal, item.origPath);
          if (origWsRel) {
            seenPaths.add(item.origPath);
            tasks.push({
              repoRelPath: item.origPath,
              wsRelPath: origWsRel,
              indexStatus: item.indexStatus,
              worktreeStatus: item.worktreeStatus,
              origPath: null,
            });
          }
        }
      }

      const files = new Map();
      await runConcurrent(tasks, 16, async task => {
        const absPath = resolve(repoRootReal, task.repoRelPath);
        const cached = prevFiles?.get(task.repoRelPath)?.snapshot ?? null;
        const snap = await readFileSnapshot(absPath, {
          maxTextBytes,
          redactContent: protectedPath(task.wsRelPath),
          cached,
          workspaceReal,
        });
        files.set(task.repoRelPath, {
          ...task,
          snapshot: snap,
        });
      });

      return {
        mode: 'git',
        workspaceReal,
        repoRootReal,
        branch: branch || null,
        commit: commit || null,
        files,
        truncated,
      };
    }
  }

  // Lightweight filesystem fallback for non-git workspaces.
  const prevFsFiles = previousSnapshot?.mode === 'fs' && previousSnapshot.workspaceReal === workspaceReal
    ? previousSnapshot.files
    : null;
  const files = new Map();
  let truncated = false;
  let totalBytes = 0;
  const visitedDirs = new Set([workspaceReal]);
  const queue = [workspaceReal];

  while (queue.length && !truncated) {
    const dir = queue.shift();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      if (entry.isDirectory()) {
        if (defaultIgnoredDirs.has(entry.name)) continue;
        const fullDir = resolve(dir, entry.name);
        if (!visitedDirs.has(fullDir)) {
          visitedDirs.add(fullDir);
          queue.push(fullDir);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.size >= maxFsFiles) {
        truncated = true;
        break;
      }
      const absPath = resolve(dir, entry.name);
      const wsRelPath = relative(workspaceReal, absPath).split(sep).join('/');
      let info;
      try {
        info = await stat(absPath);
      } catch {
        continue;
      }
      totalBytes += info.size;
      const prevItem = prevFsFiles?.get(wsRelPath);
      const reusedSnap = prevItem?.snapshot && prevItem.size === info.size && prevItem.mtimeMs === info.mtimeMs
        ? prevItem.snapshot
        : null;
      files.set(wsRelPath, {
        wsRelPath,
        absPath,
        size: info.size,
        mtimeMs: info.mtimeMs,
        snapshot: reusedSnap,
      });
    }
  }

  // For modest non-git workspaces, preload small text snapshots concurrently (reusing unchanged cached snapshots).
  if (files.size <= 250 && totalBytes <= 4 * 1024 * 1024) {
    const toRead = [...files.values()].filter(item => !item.snapshot);
    await runConcurrent(toRead, 16, async item => {
      item.snapshot = await readFileSnapshot(item.absPath, {
        maxTextBytes: Math.min(maxTextBytes, 131072),
        redactContent: protectedPath(item.wsRelPath),
        workspaceReal,
      });
    });
  }

  return {
    mode: 'fs',
    workspaceReal,
    files,
    truncated,
  };
}

export async function captureWorkspaceBaseline(workspace, {
  maxTrackedFiles = 500,
  maxReportedFiles = 100,
  maxTextBytes = 256 * 1024,
  maxDiffBytesPerFile = 65536,
  maxTotalDiffBytes = 196608,
} = {}) {
  const start = performance.now();
  const snapshot = await captureWorkspaceSnapshot(workspace, { maxTrackedFiles, maxTextBytes });
  if (!snapshot) return null;

  if (snapshot.mode === 'fs') {
    return {
      mode: 'fs',
      git: null,
      summary: {
        total: 0,
        added: 0,
        modified: 0,
        deleted: 0,
        trackedFiles: snapshot.files.size,
        truncatedFiles: snapshot.truncated,
      },
      files: [],
      totalDiffBytes: 0,
      diffTruncated: false,
      durationMs: Math.round(performance.now() - start),
    };
  }

  const sorted = [...snapshot.files.values()].sort((a, b) => a.wsRelPath.localeCompare(b.wsRelPath));
  const files = [];
  let added = 0;
  let modified = 0;
  let deleted = 0;
  let totalChanged = 0;
  let totalDiffBytes = 0;
  let diffTruncated = false;

  for (const item of sorted) {
    const isProtected = protectedPath(item.wsRelPath);
    const beforeState = (item.indexStatus === '?' && item.worktreeStatus === '?')
      ? { exists: false }
      : await readGitBlobSnapshot(snapshot.repoRootReal, snapshot.commit, item.repoRelPath, {
          maxTextBytes,
          redactContent: isProtected,
        });
    const afterState = item.snapshot;
    if (!beforeState.exists && !afterState.exists) continue;
    if (beforeState.exists && afterState.exists && beforeState.sha256 && afterState.sha256 && beforeState.sha256 === afterState.sha256) {
      continue;
    }

    const change = !beforeState.exists ? 'added' : !afterState.exists ? 'deleted' : 'modified';
    totalChanged++;
    if (change === 'added') added++;
    else if (change === 'deleted') deleted++;
    else modified++;

    if (files.length >= maxReportedFiles) continue;
    const built = buildFileChangeEntry({
      wsRelPath: item.wsRelPath,
      change,
      beforeState,
      afterState,
      isProtected,
      remainingDiffBudget: maxTotalDiffBytes - totalDiffBytes,
      maxDiffBytesPerFile,
      indexStatus: item.indexStatus,
      worktreeStatus: item.worktreeStatus,
    });
    totalDiffBytes += built.diffBytes;
    if (built.diffTruncated) diffTruncated = true;
    files.push(built.entry);
  }

  return {
    mode: 'git',
    git: {
      branch: snapshot.branch,
      commit: snapshot.commit,
      dirty: totalChanged > 0 || snapshot.files.size > 0,
      dirtyFiles: totalChanged,
    },
    summary: {
      total: totalChanged,
      added,
      modified,
      deleted,
      truncatedFiles: snapshot.truncated || totalChanged > files.length,
    },
    files,
    totalDiffBytes,
    diffTruncated,
    durationMs: Math.round(performance.now() - start),
  };
}

export async function diffWorkspaceSnapshots(before, after, {
  maxReportedFiles = 100,
  maxTextBytes = 256 * 1024,
  maxDiffBytesPerFile = 65536,
  maxTotalDiffBytes = 196608,
} = {}) {
  const start = performance.now();
  if (!before || !after || before.mode !== after.mode) return null;

  const files = [];
  const beforeStates = new Map();
  let added = 0;
  let modified = 0;
  let deleted = 0;
  let totalChanged = 0;
  let totalDiffBytes = 0;
  let diffTruncated = false;

  if (before.mode === 'git') {
    const candidates = new Set([
      ...before.files.keys(),
      ...after.files.keys(),
    ]);
    for (const item of before.files.values()) {
      if (item.origPath) candidates.add(item.origPath);
    }
    for (const item of after.files.values()) {
      if (item.origPath) candidates.add(item.origPath);
    }

    const commitChanged = before.commit !== after.commit;
    const branchChanged = before.branch !== after.branch;

    if (commitChanged) {
      let committedPathsRaw = null;
      if (before.commit && after.commit) {
        committedPathsRaw = await runGitRaw(after.workspaceReal, [
          'diff', '--name-only', '-z', before.commit, after.commit, '--', '.',
        ]);
      } else if (!before.commit && after.commit) {
        committedPathsRaw = await runGitRaw(after.workspaceReal, [
          'ls-tree', '-r', '--name-only', '-z', after.commit, '--', '.',
        ]);
      } else if (before.commit && !after.commit) {
        committedPathsRaw = await runGitRaw(before.workspaceReal, [
          'ls-tree', '-r', '--name-only', '-z', before.commit, '--', '.',
        ]);
      }
      if (committedPathsRaw) {
        for (const p of committedPathsRaw.split('\0')) {
          if (p) candidates.add(p);
        }
      }
    }

    const sortedCandidates = [...candidates].sort();
    for (const repoRelPath of sortedCandidates) {
      const wsRelPath = toWorkspaceRelPath(after.workspaceReal, after.repoRootReal, repoRelPath);
      if (!wsRelPath) continue;
      const isProtected = protectedPath(wsRelPath);

      const beforeEntry = before.files.get(repoRelPath);
      const afterEntry = after.files.get(repoRelPath);

      const beforeState = beforeEntry
        ? beforeEntry.snapshot
        : await readGitBlobSnapshot(before.repoRootReal, before.commit, repoRelPath, {
            maxTextBytes,
            redactContent: isProtected,
          });
      const afterState = afterEntry
        ? afterEntry.snapshot
        : await readFileSnapshot(resolve(after.repoRootReal, repoRelPath), {
            maxTextBytes,
            redactContent: isProtected,
            workspaceReal: after.workspaceReal || after.repoRootReal,
          });

      if (!beforeState.exists && !afterState.exists) continue;
      if (beforeState.exists && afterState.exists) {
        if (beforeState.sha256 && afterState.sha256 && beforeState.sha256 === afterState.sha256) {
          continue;
        }
      }

      const change = !beforeState.exists ? 'added' : !afterState.exists ? 'deleted' : 'modified';
      totalChanged++;
      if (change === 'added') added++;
      else if (change === 'deleted') deleted++;
      else modified++;

      if (files.length >= maxReportedFiles) continue;
      const built = buildFileChangeEntry({
        wsRelPath,
        change,
        beforeState,
        afterState,
        isProtected,
        remainingDiffBudget: maxTotalDiffBytes - totalDiffBytes,
        maxDiffBytesPerFile,
      });
      totalDiffBytes += built.diffBytes;
      if (built.diffTruncated) diffTruncated = true;
      files.push(built.entry);
      beforeStates.set(wsRelPath, beforeState);
    }

    const hasChanges = totalChanged > 0 || commitChanged || branchChanged;
    const gitResult = {
      hasChanges,
      mode: 'git',
      git: {
        branchBefore: before.branch,
        branchAfter: after.branch,
        commitBefore: before.commit,
        commitAfter: after.commit,
        branchChanged,
        commitChanged,
      },
      summary: {
        total: totalChanged,
        added,
        modified,
        deleted,
        truncatedFiles: before.truncated || after.truncated || totalChanged > files.length,
      },
      files,
      totalDiffBytes,
      diffTruncated,
      durationMs: Math.round(performance.now() - start),
    };
    Object.defineProperty(gitResult, beforeStatesSymbol, { value: beforeStates, enumerable: true, configurable: true });
    return gitResult;
  }

  // Non-git filesystem comparison.
  const allPaths = new Set([...before.files.keys(), ...after.files.keys()]);
  const sortedPaths = [...allPaths].sort();
  for (const wsRelPath of sortedPaths) {
    const bItem = before.files.get(wsRelPath) || null;
    const aItem = after.files.get(wsRelPath) || null;
    const isProtected = protectedPath(wsRelPath);

    if (!bItem && aItem) {
      const afterState = aItem.snapshot ?? await readFileSnapshot(aItem.absPath, {
        maxTextBytes,
        redactContent: isProtected,
        workspaceReal: after.workspaceReal,
      });
      totalChanged++;
      added++;
      if (files.length >= maxReportedFiles) continue;
      const built = buildFileChangeEntry({
        wsRelPath,
        change: 'added',
        beforeState: { exists: false },
        afterState,
        isProtected,
        remainingDiffBudget: maxTotalDiffBytes - totalDiffBytes,
        maxDiffBytesPerFile,
      });
      totalDiffBytes += built.diffBytes;
      if (built.diffTruncated) diffTruncated = true;
      files.push(built.entry);
      beforeStates.set(wsRelPath, { exists: false });
      continue;
    }

    if (bItem && !aItem) {
      const beforeState = bItem.snapshot ?? { exists: true, bytes: bItem.size, sha256: null, binary: false, text: null, redacted: isProtected };
      totalChanged++;
      deleted++;
      if (files.length >= maxReportedFiles) continue;
      const built = buildFileChangeEntry({
        wsRelPath,
        change: 'deleted',
        beforeState,
        afterState: { exists: false },
        isProtected,
        remainingDiffBudget: maxTotalDiffBytes - totalDiffBytes,
        maxDiffBytesPerFile,
      });
      totalDiffBytes += built.diffBytes;
      if (built.diffTruncated) diffTruncated = true;
      files.push(built.entry);
      beforeStates.set(wsRelPath, beforeState);
      continue;
    }

    if (bItem && aItem) {
      const metaChanged = bItem.size !== aItem.size || bItem.mtimeMs !== aItem.mtimeMs;
      const hashChanged = Boolean(bItem.snapshot?.sha256 && aItem.snapshot?.sha256 && bItem.snapshot.sha256 !== aItem.snapshot.sha256);
      if (!metaChanged && !hashChanged) continue;
      const beforeState = bItem.snapshot ?? { exists: true, bytes: bItem.size, sha256: null, binary: false, text: null, redacted: isProtected };
      const afterState = aItem.snapshot ?? await readFileSnapshot(aItem.absPath, {
        maxTextBytes,
        redactContent: isProtected,
        workspaceReal: after.workspaceReal,
      });
      if (beforeState.sha256 && afterState.sha256 && beforeState.sha256 === afterState.sha256) continue;
      totalChanged++;
      modified++;
      if (files.length >= maxReportedFiles) continue;
      const built = buildFileChangeEntry({
        wsRelPath,
        change: 'modified',
        beforeState,
        afterState,
        isProtected,
        remainingDiffBudget: maxTotalDiffBytes - totalDiffBytes,
        maxDiffBytesPerFile,
      });
      totalDiffBytes += built.diffBytes;
      if (built.diffTruncated) diffTruncated = true;
      files.push(built.entry);
      beforeStates.set(wsRelPath, beforeState);
    }
  }

  const fsResult = {
    hasChanges: totalChanged > 0,
    mode: 'fs',
    git: null,
    summary: {
      total: totalChanged,
      added,
      modified,
      deleted,
      truncatedFiles: before.truncated || after.truncated || totalChanged > files.length,
    },
    files,
    totalDiffBytes,
    diffTruncated,
    durationMs: Math.round(performance.now() - start),
  };
  Object.defineProperty(fsResult, beforeStatesSymbol, { value: beforeStates, enumerable: true, configurable: true });
  return fsResult;
}

export function createAuditLogger({
  filePath = null,
  enabled = Boolean(filePath),
  sessionId = randomUUID(),
  redact = null,
  onError = null,
} = {}) {
  const startedAt = performance.now();
  let seq = 0;
  let paused = false;
  let pauseCount = 0;
  let closed = false;
  let dirReady = false;
  let writeChain = Promise.resolve();
  let reportedError = false;
  let lastWriteError = null;

  const counters = {
    events: 0,
    turns: 0,
    modelCalls: 0,
    toolCalls: 0,
    shellCommands: 0,
    shellSucceeded: 0,
    shellFailed: 0,
    fileChangeEvents: 0,
    filesChanged: 0,
    annotations: 0,
    writeErrors: 0,
    lastTurnId: null,
    lastCompletedTurnId: null,
  };

  let committedLastTurnId = null;
  let committedLastCompletedTurnId = null;
  const pendingTurnEntries = [];
  const pendingCompletedTurnEntries = [];

  const syncTurnPointers = () => {
    counters.lastTurnId = pendingTurnEntries.length ? pendingTurnEntries.at(-1).turnId : committedLastTurnId;
    counters.lastCompletedTurnId = pendingCompletedTurnEntries.length ? pendingCompletedTurnEntries.at(-1).turnId : committedLastCompletedTurnId;
  };

  function enqueueWrite(line, { onSuccess, onFailure } = {}) {
    if (!filePath) {
      onSuccess?.();
      return;
    }
    writeChain = writeChain.then(async () => {
      try {
        if (!dirReady) {
          await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
          dirReady = true;
        }
        await appendFile(filePath, line, { encoding: 'utf8', mode: 0o600 });
        onSuccess?.();
      } catch (error) {
        counters.writeErrors++;
        lastWriteError = error?.message || String(error);
        onFailure?.();
        if (!reportedError) {
          reportedError = true;
          onError?.(error);
        }
      }
    });
  }

  function record(type, data = {}, meta = {}) {
    if (!enabled || closed) return null;
    if (paused && type !== 'audit.paused' && type !== 'audit.resumed' && type !== 'session.end') {
      return null;
    }

    const cleanMeta = {};
    for (const [k, v] of Object.entries(meta)) {
      if (v !== undefined && v !== null) cleanMeta[k] = v;
    }

    const entry = {
      schema: auditSchemaVersion,
      seq: ++seq,
      ts: new Date().toISOString(),
      elapsedMs: Math.round(performance.now() - startedAt),
      sessionId,
      type,
      ...cleanMeta,
      data: sanitizeValue(data, redact),
    };

    const turnToken = cleanMeta.turnId !== undefined ? { turnId: cleanMeta.turnId } : null;
    const completedTurnToken = (type === 'turn.end' && cleanMeta.turnId !== undefined) ? { turnId: cleanMeta.turnId } : null;
    if (turnToken) pendingTurnEntries.push(turnToken);
    if (completedTurnToken) pendingCompletedTurnEntries.push(completedTurnToken);
    syncTurnPointers();

    const shellSuccess = type === 'tool.result' && data?.tool === 'shell' &&
      ((data.status === 'ok' && data.exitCode === 0) || (data.status === 'ok' && data.background === true));
    const filesDelta = type === 'file.changes' ? (Number(data?.summary?.total) || 0) : 0;

    const adjustCounters = delta => {
      counters.events = Math.max(0, counters.events + delta);
      if (type === 'turn.start') counters.turns = Math.max(0, counters.turns + delta);
      else if (type === 'model.response') counters.modelCalls = Math.max(0, counters.modelCalls + delta);
      else if (type === 'tool.call') counters.toolCalls = Math.max(0, counters.toolCalls + delta);
      else if (type === 'tool.result' && data?.tool === 'shell' && data?.status !== 'skipped') {
        counters.shellCommands = Math.max(0, counters.shellCommands + delta);
        if (shellSuccess) counters.shellSucceeded = Math.max(0, counters.shellSucceeded + delta);
        else counters.shellFailed = Math.max(0, counters.shellFailed + delta);
      } else if (type === 'file.changes') {
        counters.fileChangeEvents = Math.max(0, counters.fileChangeEvents + delta);
        counters.filesChanged = Math.max(0, counters.filesChanged + delta * filesDelta);
      } else if (type === 'turn.annotation') counters.annotations = Math.max(0, counters.annotations + delta);
    };

    const settleTurnTokens = committed => {
      if (turnToken) {
        const idx = pendingTurnEntries.indexOf(turnToken);
        if (idx >= 0) pendingTurnEntries.splice(idx, 1);
        if (committed) committedLastTurnId = turnToken.turnId;
      }
      if (completedTurnToken) {
        const idx = pendingCompletedTurnEntries.indexOf(completedTurnToken);
        if (idx >= 0) pendingCompletedTurnEntries.splice(idx, 1);
        if (committed) committedLastCompletedTurnId = completedTurnToken.turnId;
      }
      syncTurnPointers();
    };

    adjustCounters(1);
    enqueueWrite(JSON.stringify(entry) + '\n', {
      onSuccess: () => settleTurnTokens(true),
      onFailure: () => {
        adjustCounters(-1);
        settleTurnTokens(false);
      },
    });
    return entry;
  }

  function pause() {
    if (!enabled || closed || paused) return false;
    paused = true;
    pauseCount++;
    record('audit.paused', {});
    return true;
  }

  function resume() {
    if (!enabled || closed || !paused) return false;
    paused = false;
    record('audit.resumed', {});
    return true;
  }

  function stats() {
    return {
      enabled,
      paused,
      pauseCount,
      closed,
      sessionId,
      filePath,
      lastWriteError,
      ...counters,
    };
  }

  async function flush({ strict = false } = {}) {
    await writeChain;
    if (strict && counters.writeErrors > 0) {
      throw Error(`Audit log encountered ${counters.writeErrors} write error(s): ${lastWriteError || 'unknown error'}`);
    }
    return { ok: counters.writeErrors === 0, writeErrors: counters.writeErrors, lastWriteError };
  }

  async function close(summary = {}) {
    if (closed) {
      await writeChain;
      return;
    }
    if (enabled) {
      record('session.end', {
        ...summary,
        totals: {
          events: counters.events + 1,
          turns: counters.turns,
          modelCalls: counters.modelCalls,
          toolCalls: counters.toolCalls,
          shellCommands: counters.shellCommands,
          shellSucceeded: counters.shellSucceeded,
          shellFailed: counters.shellFailed,
          fileChangeEvents: counters.fileChangeEvents,
          filesChanged: counters.filesChanged,
          annotations: counters.annotations,
        },
      });
    }
    closed = true;
    await writeChain;
  }

  return {
    sessionId,
    filePath,
    get enabled() { return enabled; },
    get paused() { return paused; },
    get pauseCount() { return pauseCount; },
    record,
    pause,
    resume,
    stats,
    flush,
    close,
  };
}

export function parseAuditJsonl(text, { tolerant = false, onSkippedLine = null } = {}) {
  const events = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch (error) {
      if (tolerant) {
        onSkippedLine?.(i + 1, error);
        continue;
      }
      throw Error(`Invalid JSON on audit line ${i + 1}: ${error.message}`);
    }
  }
  return events;
}

function userPartsToText(parts) {
  if (!Array.isArray(parts)) return '';
  const chunks = [];
  for (const part of parts) {
    if (typeof part?.text === 'string' && part.text) {
      chunks.push(part.text);
    } else if (part?.inlineData) {
      const mime = part.inlineData.mimeType || 'application/octet-stream';
      const bytes = part.inlineData.bytes ?? 0;
      chunks.push(`[inline ${mime} · ${bytes} bytes]`);
    }
  }
  return chunks.join('\n');
}

const editToolNames = new Set(['edit_file', 'multi_edit', 'write_file', 'delete_file', 'move_file']);

const nonVerifyingFlagSet = new Set([
  '--help', '-h', '--version', '-V', '--collect-only', '--collectonly', '--co', '--dry-run', '--list-tests', '--listTests', '--list',
  '--show-config', '--showConfig', '--just-print', '--recon', '--question', '--print-data-base',
  '--fixtures', '--fixtures-per-test', '--markers', '--setup-plan', '--setupplan', '--setup-only', '--setuponly', '--setup-show', '--setupshow',
  '--listFilesOnly', '--print-config', '--no-run', '--no-execute', '--init', '--show-only', '--print-labels', '--list-groups', '--list-suites',
]);
const dashVIsVersionCommands = new Set([
  'tsc', 'node', 'eslint', 'vitest', 'jest', 'mocha', 'prettier', 'npm', 'pnpm', 'yarn', 'bun',
]);

function tokenizeShellWords(seg) {
  const words = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasToken = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      hasToken = true;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        const next = seg[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          cur += next;
          i++;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        words.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) words.push(cur);
  return words;
}

function isMakeDryRunFlagToken(token, allowBareCluster = false) {
  const raw = String(token || '').trim();
  if (!raw) return false;
  if (raw === '--dry-run' || raw === '--just-print' || raw === '--recon' || raw === '--question' || raw === '--print-data-base') return true;
  if (raw.startsWith('--')) return false;
  const cluster = raw.startsWith('-') ? raw.slice(1) : (allowBareCluster ? raw : '');
  if (!cluster || !/^[A-Za-z]/.test(cluster)) return false;
  for (let i = 0; i < cluster.length; i++) {
    const ch = cluster[i];
    // Stop at GNU make short flags that take an immediate argument (`-C`, `-f`, `-I`, `-l`, `-o`, `-W`, `-O`, e.g. `-nC.`).
    if ('CfIloWO'.includes(ch)) break;
    if (ch === 'n' || ch === 'q' || ch === 'p') return true;
    if (!/[A-Za-z0-9]/.test(ch)) break;
  }
  return false;
}

function hasNonVerifyingEnvAssignment(envName, envVal) {
  const name = String(envName || '');
  const val = String(envVal || '').trim();
  if (!val) return false;
  if (name === 'MAKEFLAGS' || name === 'GNUMAKEFLAGS' || name === 'MFLAGS') {
    const tokens = tokenizeShellWords(val);
    return tokens.some(tok => isMakeDryRunFlagToken(tok, true));
  }
  if (name === 'PYTEST_ADDOPTS') {
    const tokens = tokenizeShellWords(val);
    return tokens.some(tok => {
      const flag = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;
      return nonVerifyingFlagSet.has(flag);
    });
  }
  if (name === 'GOFLAGS') {
    const tokens = tokenizeShellWords(val);
    return tokens.some(tok => {
      const flag = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;
      return flag === '-n' || flag === '--n' || flag === '-c' || flag === '-list' || flag === '--list' || flag === '-test.list' || flag === '--test.list';
    });
  }
  if (/^npm_config_dry_run$/i.test(name)) {
    return !/^(?:false|0|no)$/i.test(val);
  }
  return false;
}

function hasNonVerifyingFlag(words) {
  const cmd = String(words[0] || '').toLowerCase();
  const sub = String(words[1] || '').toLowerCase();
  const dashVMeansVersion = dashVIsVersionCommands.has(cmd) || (cmd === 'npx' && dashVIsVersionCommands.has(sub));
  const isMake = cmd === 'make' || cmd === 'gmake' || cmd === 'bmake';
  const isGoTest = cmd === 'go' && sub === 'test';
  const isDotnetTest = cmd === 'dotnet' && sub === 'test';
  const isCtest = cmd === 'ctest';
  const isGradle = cmd === 'gradle' || cmd === 'gradlew' || cmd === './gradlew';
  for (let i = 1; i < words.length; i++) {
    const raw = words[i];
    const eqIdx = raw.indexOf('=');
    const flagName = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const flagVal = eqIdx > 0 ? raw.slice(eqIdx + 1).trim().toLowerCase() : null;
    if (nonVerifyingFlagSet.has(flagName)) {
      if (flagVal === 'false' || flagVal === '0' || flagVal === 'no') continue;
      return true;
    }
    if (dashVMeansVersion && flagName === '-v') return true;
    if (isMake && isMakeDryRunFlagToken(flagName, false)) return true;
    if (isMake && eqIdx > 0 && hasNonVerifyingEnvAssignment(flagName, raw.slice(eqIdx + 1))) return true;
    if (isGoTest && (flagName === '-n' || flagName === '--n' || flagName === '-list' || flagName === '--list' || flagName === '-test.list' || flagName === '--test.list' || flagName === '-c')) return true;
    if (isDotnetTest && flagName === '-t') return true;
    if (isCtest && (flagName === '-N' || (/^-[A-Za-z]+$/.test(flagName) && flagName.slice(1).includes('N')))) return true;
    if (isGradle && flagName === '-m') return true;
  }
  return false;
}

function isGitDiffCheckWords(words) {
  if (String(words[0] || '').toLowerCase() !== 'git') return false;
  if (String(words[1] || '').toLowerCase() !== 'diff') return false;
  for (let i = 2; i < words.length; i++) {
    if (words[i] === '--') return false; // Anything after `--` is a pathspec, NOT the `--check` flag
    if (words[i] === '--check') return true;
  }
  return false;
}

function isSingleVerificationSegment(rawSeg) {
  let seg = String(rawSeg || '').trim();
  if (!seg) return false;
  // Reject negated exit status (`! npm test`) or subshell wrappers hiding exit codes.
  if (seg.startsWith('!')) return false;
  const leadingEnvRe = /^([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s]+))\s+/;
  let envMatch;
  while ((envMatch = leadingEnvRe.exec(seg)) !== null) {
    const envName = envMatch[1];
    const envVal = envMatch[2] ?? envMatch[3] ?? envMatch[4] ?? '';
    if (hasNonVerifyingEnvAssignment(envName, envVal)) return false;
    seg = seg.slice(envMatch[0].length);
  }
  seg = seg.replace(/^(?:(?:env|time|sudo)\s+|timeout\s+\S+\s+)+/, '');
  // Also catch env assignments placed after `env` (`env MAKEFLAGS=-n make test`).
  while ((envMatch = leadingEnvRe.exec(seg)) !== null) {
    const envName = envMatch[1];
    const envVal = envMatch[2] ?? envMatch[3] ?? envMatch[4] ?? '';
    if (hasNonVerifyingEnvAssignment(envName, envVal)) return false;
    seg = seg.slice(envMatch[0].length);
  }
  const words = tokenizeShellWords(seg);
  if (!words.length) return false;
  if (hasNonVerifyingFlag(words)) return false;
  const normalizedSeg = words.join(' ');
  if (isGitDiffCheckWords(words)) return true;
  // Reject non-verifying vitest subcommands regardless of any preceding flags or flag values
  // (e.g. `vitest --exclude run list`, `npx vitest --root typecheck list`, `vitest --coverage.provider v8 list`).
  // Only treat `run`/`typecheck` as the vitest subcommand when it is the immediate first argument after `vitest`.
  const firstWord = String(words[0] || '').toLowerCase();
  const secondWord = String(words[1] || '').toLowerCase();
  const vitestArgStart = firstWord === 'vitest' ? 1 : (firstWord === 'npx' && secondWord === 'vitest' ? 2 : -1);
  if (vitestArgStart >= 0 && vitestArgStart < words.length) {
    const firstVitestArg = String(words[vitestArgStart] || '').toLowerCase();
    if (firstVitestArg !== 'run' && firstVitestArg !== 'typecheck') {
      for (let i = vitestArgStart; i < words.length; i++) {
        const w = words[i];
        if (w === '--') break;
        const sub = w.toLowerCase();
        if (sub === 'list' || sub === 'init' || sub === 'bench' || sub === 'inspect') {
          return false;
        }
      }
    }
  }
  return (
    /^(?:npm|pnpm|yarn|bun)\s+(?:test|check|lint|typecheck|build)(?:\s|$)/i.test(normalizedSeg) ||
    /^(?:npm|pnpm|yarn|bun)\s+run\s+(?:test|tests|check|lint|typecheck|build)(?:(?::[\w:-]+)|(?:[-_](?:unit|int|integration|e2e|all|ci|types|type|ts|js|lint|fmt|format|check|build|cov|coverage|smoke|fast|full|watchless)))?(?:\s|$)/i.test(normalizedSeg) ||
    /^npx\s+(?:vitest|jest|mocha|tsc|eslint|biome\s+check|playwright\s+test|cypress\s+run|ava|tap|uvu|c8|nyc|prettier\s+--check)(?:\s|$)/i.test(normalizedSeg) ||
    /^node\s+(?:--test|--check)(?:\s|$)/i.test(normalizedSeg) ||
    /^(?:pytest|py\.test|tox|nox|mypy|pyright|ruff\s+check|flake8|pylint|bandit|unittest)(?:\s|$)/i.test(normalizedSeg) ||
    /^python3?\s+-m\s+(?:pytest|unittest|mypy|ruff\s+check|flake8|py_compile|compileall)(?:\s|$)/i.test(normalizedSeg) ||
    /^cargo\s+(?:test|nextest\s+run|check|clippy|build)(?:\s|$)/i.test(normalizedSeg) ||
    /^go\s+(?:test|vet|build)(?:\s|$)/i.test(normalizedSeg) ||
    /^(?:vitest|jest|mocha|tsc|eslint|biome\s+check|rspec|phpunit|ctest|bats|shellcheck)(?:\s|$)/i.test(normalizedSeg) ||
    /^bundle\s+exec\s+(?:rspec|rake\s+test|rubocop)(?:\s|$)/i.test(normalizedSeg) ||
    /^(?:mvn|mvnw|\.\/mvnw|gradle|gradlew|\.\/gradlew)\s+(?:test|check|verify|build)(?:\s|$)/i.test(normalizedSeg) ||
    /^make\s+(?:test|check|lint|verify)(?:\s|$)/i.test(normalizedSeg) ||
    /^dotnet\s+(?:test|build)(?:\s|$)/i.test(normalizedSeg) ||
    /^mix\s+test(?:\s|$)/i.test(normalizedSeg) ||
    /^zig\s+build\s+test(?:\s|$)/i.test(normalizedSeg)
  );
}

function splitShellStatementsAndClauses(raw) {
  // Single-pass O(n) shell lexer respecting single quotes, double quotes, backslash escapes,
  // `#` comments at word boundaries, FD redirections (`2>&1`, `&>/dev/null`), and unquoted operators.
  const statements = [];
  let curStmt = [];
  let buf = '';
  let quote = null; // "'" or '"'
  let atWordStart = true;
  let ambiguous = false;

  const pushClause = () => {
    const trimmed = buf.trim();
    curStmt.push(trimmed);
    buf = '';
    atWordStart = true;
  };
  const pushOp = op => {
    pushClause();
    curStmt.push(op);
  };
  const endStmt = () => {
    if (buf.trim() || curStmt.length) {
      pushClause();
      statements.push(curStmt);
      curStmt = [];
    }
    atWordStart = true;
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1] || '';

    if (quote === "'") {
      buf += ch;
      if (ch === "'") quote = null;
      atWordStart = false;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < raw.length) {
        buf += ch + next;
        i++;
        atWordStart = false;
        continue;
      }
      buf += ch;
      if (ch === '"') quote = null;
      atWordStart = false;
      continue;
    }

    // Unquoted state
    if (ch === '\\' && i + 1 < raw.length) {
      buf += ch + next;
      i++;
      atWordStart = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      atWordStart = false;
      continue;
    }
    if (ch === '#' && atWordStart) {
      // Comment runs until newline (let the newline handler apply continuation or statement break).
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length && raw[i] === '\n') i--;
      continue;
    }
    if (ch === '\n') {
      // In POSIX shell, a newline right after `&&`, `||`, or `|` continues the compound command.
      const lastTok = curStmt.at(-1);
      if (!buf.trim() && (lastTok === '&&' || lastTok === '||' || lastTok === '|')) {
        atWordStart = true;
        continue;
      }
      endStmt();
      continue;
    }
    if (ch === ';') {
      endStmt();
      continue;
    }
    if (ch === '&' && next === '&') {
      pushOp('&&');
      i++;
      continue;
    }
    if (ch === '|' && next === '|') {
      pushOp('||');
      i++;
      continue;
    }
    if (ch === '|') {
      pushOp('|');
      continue;
    }
    if (ch === '&') {
      // Allow FD/output redirections (`>&1`, `2>&1`, `&>`, `&>>`), reject standalone background `&`.
      const prev = i > 0 ? raw[i - 1] : '';
      if (prev === '>' || next === '>') {
        buf += ch;
        atWordStart = false;
        continue;
      }
      pushOp('&');
      continue;
    }
    if (ch === '<' && next === '<') {
      ambiguous = true;
      buf += '<<';
      i++;
      atWordStart = false;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      ambiguous = true;
      buf += ch;
      atWordStart = false;
      continue;
    }
    buf += ch;
    atWordStart = /\s/.test(ch);
  }
  endStmt();
  return { statements, ambiguous, unclosedQuote: quote !== null };
}

function isPureSetPipefailClause(rawClause) {
  const seg = String(rawClause || '').trim();
  // Strict allowlist: unquoted, unconditional `set` enabling `-o pipefail` with only simple `-flags`.
  return /^set(?:\s+-[a-zA-Z]+)*\s+-[a-zA-Z]*o\s+pipefail(?:\s+-[a-zA-Z]+)*$/.test(seg);
}

function isPureDisablePipefailClause(rawClause) {
  const seg = String(rawClause || '').trim();
  return /^set(?:\s+[-+][a-zA-Z]+)*\s+\+[a-zA-Z]*o\s+pipefail(?:\s+[-+][a-zA-Z]+)*$/.test(seg);
}

function isSafeLeadingSetupClause(rawClause) {
  const seg = String(rawClause || '').trim();
  if (!seg) return false;
  // Reject quotes-obfuscated commands, subshells, command substitutions, leading redirects, or `!`.
  if (/[`$|&;<>()]/.test(seg) || seg.startsWith('!')) return false;
  if (isPureSetPipefailClause(seg) || isPureDisablePipefailClause(seg)) return true;
  if (isSingleVerificationSegment(seg)) return true;
  // Allow simple workspace navigation / env setup / harmless print before a verifier.
  if (/^cd(?:\s+(?:"[^"$`\\]*"|'[^']*'|[^\s"'\\]+))?$/.test(seg)) return true;
  if (/^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"$`\\]*"|'[^']*'|[^\s"'\\]+)(?:\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"$`\\]*"|'[^']*'|[^\s"'\\]+))*$/.test(seg)) {
    const assignRe = /([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"$`\\]*)"|'([^']*)'|([^\s"'\\]+))/g;
    let am;
    while ((am = assignRe.exec(seg)) !== null) {
      const envName = am[1];
      const envVal = am[2] ?? am[3] ?? am[4] ?? '';
      if (hasNonVerifyingEnvAssignment(envName, envVal)) return false;
    }
    return true;
  }
  return false;
}

function classifyVerificationCommand(command) {
  const raw = String(command || '').trim();
  if (!raw) return { isStrictVerifier: false, hasAnyVerifier: false };
  const { statements, ambiguous, unclosedQuote } = splitShellStatementsAndClauses(raw);
  if (!statements.length || unclosedQuote) return { isStrictVerifier: false, hasAnyVerifier: false };

  const finalStmt = statements.at(-1);
  // Check whether ANY clause in ANY statement invokes a recognized verification command
  // (used on non-zero exits so failing multi-statement commands like `npm test; exit $?` or `git status && npm test`
  // still invalidate prior verification).
  let hasAnyVerifier = false;
  for (const stmt of statements) {
    for (let i = 0; i < stmt.length; i += 2) {
      if (isSingleVerificationSegment(stmt[i])) {
        hasAnyVerifier = true;
        break;
      }
    }
    if (hasAnyVerifier) break;
  }
  if (ambiguous) return { isStrictVerifier: false, hasAnyVerifier };

  // Strict allowlist for all statements preceding the final statement:
  // every preceding statement must be a single unconditional allowlisted setup or verifier clause.
  // Any arbitrary/conditional/redirected/early-exit prior statement conservatively returns false.
  let pipefailActive = false;
  for (let sIdx = 0; sIdx < statements.length - 1; sIdx++) {
    const stmt = statements[sIdx];
    if (stmt.length !== 1) return { isStrictVerifier: false, hasAnyVerifier };
    const clause = stmt[0];
    if (!isSafeLeadingSetupClause(clause)) return { isStrictVerifier: false, hasAnyVerifier };
    if (isPureSetPipefailClause(clause)) pipefailActive = true;
    else if (isPureDisablePipefailClause(clause)) pipefailActive = false;
  }

  // Only the final non-empty statement determines the shell command's exit status.
  // Conservatively reject any backgrounding `&` or conditional fallback `||` anywhere in the final statement,
  // reducing finalStmt strictly to a pure `&&`-chain of pipelines.
  if (finalStmt.some((tok, idx) => idx % 2 === 1 && (tok === '&' || tok === '||'))) {
    return { isStrictVerifier: false, hasAnyVerifier };
  }

  // Split the pure `&&`-chain into pipelines (each pipeline is a list of `|`-separated command clauses).
  const pipelines = [];
  let curPipeline = [];
  for (let i = 0; i < finalStmt.length; i++) {
    const tok = finalStmt[i];
    if (i % 2 === 1) {
      if (tok === '&&') {
        pipelines.push(curPipeline);
        curPipeline = [];
      }
      continue;
    }
    curPipeline.push(tok);
  }
  if (curPipeline.length) pipelines.push(curPipeline);

  let stmtPipefail = pipefailActive;
  for (const pipeline of pipelines) {
    if (!pipeline.length) return { isStrictVerifier: false, hasAnyVerifier };
    const pipelineNegated = pipeline[0].trimStart().startsWith('!');
    if (!pipelineNegated) {
      for (let pIdx = 0; pIdx < pipeline.length; pIdx++) {
        const seg = pipeline[pIdx];
        if (!isSingleVerificationSegment(seg)) continue;
        // Reject unquoted command substitution (`$(...)` or backticks) inside the verifier clause.
        if (/`|\$\(/.test(seg)) return { isStrictVerifier: false, hasAnyVerifier };
        const isLastInPipeline = pIdx === pipeline.length - 1;
        if (isLastInPipeline || stmtPipefail) {
          return { isStrictVerifier: true, hasAnyVerifier: true };
        }
      }
    }
    // Every pipeline preceding the verifier must itself be a single allowlisted setup or verifier clause
    // so early-exit / exec / arbitrary control-flow clauses before the verifier can never pass.
    if (pipeline.length !== 1 || !isSafeLeadingSetupClause(pipeline[0])) {
      return { isStrictVerifier: false, hasAnyVerifier };
    }
    const seg = pipeline[0];
    if (isPureSetPipefailClause(seg)) stmtPipefail = true;
    else if (isPureDisablePipefailClause(seg)) stmtPipefail = false;
  }
  return { isStrictVerifier: false, hasAnyVerifier };
}

function isVerificationCommand(command) {
  return classifyVerificationCommand(command).isStrictVerifier;
}

function partitionEventsBySession(events) {
  const buckets = [];
  const openBySessionId = new Map();
  let currentDefault = null;

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const sid = event.sessionId ? String(event.sessionId) : null;
    if (event.type === 'session.start') {
      const bucket = { sessionId: sid, events: [event] };
      buckets.push(bucket);
      if (sid) openBySessionId.set(sid, bucket);
      else currentDefault = bucket;
      continue;
    }
    if (sid) {
      let bucket = openBySessionId.get(sid);
      if (!bucket) {
        bucket = { sessionId: sid, events: [] };
        buckets.push(bucket);
        openBySessionId.set(sid, bucket);
      }
      bucket.events.push(event);
    } else {
      if (!currentDefault) {
        currentDefault = buckets.at(-1) || { sessionId: null, events: [] };
        if (!buckets.length) buckets.push(currentDefault);
      }
      currentDefault.events.push(event);
    }
  }
  return buckets.filter(b => b.events.length > 0);
}

const omittedAuditMediaPattern = /\[(?:inline [^\]]+; omitted|attachment omitted in audit:[^\]]*|attachment:\s*[^\]]+)\]/i;

function eventContainsMultimodalMedia(event) {
  if (!event || typeof event !== 'object') return false;
  const data = event.data || {};
  if (
    data.hasMultimodalInput ||
    data.hasMultimodalObservation ||
    data.media === true ||
    data.result?.media === true
  ) {
    return true;
  }
  const hasMediaInParts = parts => Array.isArray(parts) && parts.some(p =>
    Boolean(p?.inlineData) ||
    (typeof p?.text === 'string' && omittedAuditMediaPattern.test(p.text)),
  );
  const hasMediaInMessages = msgs => Array.isArray(msgs) && msgs.some(m =>
    Boolean(m?._hasUserMedia || m?._hasMediaObservation || m?.hasMultimodalInput) ||
    hasMediaInParts(m?.parts) ||
    (typeof m?.content === 'string' && omittedAuditMediaPattern.test(m.content)),
  );
  if (hasMediaInParts(data.parts)) return true;
  if (hasMediaInMessages(data.restoredContents) || hasMediaInMessages(data.keptMessages)) return true;
  if (event.type === 'subagent.trace') {
    if (hasMediaInMessages(data.messages)) return true;
    if (Array.isArray(data.events) && data.events.some(se => eventContainsMultimodalMedia(se))) return true;
  }
  return false;
}

function convertGeminiContentsToTrainingMessages(contents, idPrefix = 'ctx', { markAsRestored = true } = {}) {
  if (!Array.isArray(contents)) return [];
  const out = [];
  let syntheticSeq = 0;
  let lastRoundCallIds = [];

  for (const msg of contents) {
    if (!msg || typeof msg !== 'object') continue;
    const parts = Array.isArray(msg.parts) ? msg.parts : [];
    if (msg.role === 'user') {
      const hasInlineMedia = parts.some(p => Boolean(p?.inlineData));
      const hasOmittedMediaText = parts.some(p => typeof p?.text === 'string' && omittedAuditMediaPattern.test(p.text));
      const fnResponses = parts.filter(p => p?.functionResponse);
      if (fnResponses.length) {
        const seenRespCallIds = new Set();
        fnResponses.forEach((p, idx) => {
          const fr = p.functionResponse;
          let callId = fr.id && !seenRespCallIds.has(fr.id)
            ? fr.id
            : (lastRoundCallIds[idx] && !seenRespCallIds.has(lastRoundCallIds[idx]))
              ? lastRoundCallIds[idx]
              : `${idPrefix}_call_${++syntheticSeq}`;
          while (seenRespCallIds.has(callId)) {
            callId = `${idPrefix}_call_${++syntheticSeq}`;
          }
          seenRespCallIds.add(callId);
          const respTruncated = Boolean(fr.response?.auditContentTruncated || fr.response?.auditTruncated);
          out.push({
            role: 'tool',
            tool_call_id: callId,
            name: fr.name || 'unknown',
            content: JSON.stringify(fr.response ?? {}),
            ...(respTruncated ? { _auditContentTruncated: true } : {}),
            ...(idx === fnResponses.length - 1 && (hasInlineMedia || hasOmittedMediaText) ? { _hasMediaObservation: true } : {}),
          });
        });
        const steerNotes = parts
          .filter(p => typeof p?.text === 'string' && p.text.trim())
          .map(p => p.text.trim());
        if (steerNotes.length) {
          out.push({ role: 'user', content: steerNotes.join('\n'), steered: true });
        }
      } else {
        const text = userPartsToText(parts);
        if (text) {
          out.push({
            role: 'user',
            content: text,
            ...(hasInlineMedia || hasOmittedMediaText ? { _hasUserMedia: true } : {}),
          });
        }
      }
      continue;
    }
    if (msg.role === 'model' || msg.role === 'assistant') {
      const thoughts = parts.filter(p => p?.thought && typeof p?.text === 'string').map(p => p.text).join('');
      const text = parts.filter(p => !p?.thought && typeof p?.text === 'string').map(p => p.text).join('');
      const calls = parts.map(p => p?.functionCall).filter(Boolean);
      const seenModelCallIds = new Set();
      const mappedCalls = calls.map((c, idx) => {
        let id = c.id || `${idPrefix}_call_${++syntheticSeq}_${idx}`;
        while (seenModelCallIds.has(id)) {
          id = `${idPrefix}_call_${++syntheticSeq}_${idx}`;
        }
        seenModelCallIds.add(id);
        return {
          id,
          type: 'function',
          function: {
            name: c.name || 'unknown',
            arguments: c.rawArgs !== undefined ? String(c.rawArgs) : JSON.stringify(c.args ?? {}),
          },
          ...(c.invalidArgsError ? { invalidArgsError: c.invalidArgsError } : {}),
          ...(c.rawTruncated ? { rawTruncated: true } : {}),
        };
      });
      lastRoundCallIds = mappedCalls.map(c => c.id);
      const assistantMsg = { role: 'assistant', content: text };
      if (omittedAuditMediaPattern.test(text)) {
        assistantMsg._hasMediaObservation = true;
      }
      if (thoughts) assistantMsg.reasoning = thoughts;
      if (Array.isArray(msg.reasoningDetails) && msg.reasoningDetails.length) assistantMsg.reasoningDetails = msg.reasoningDetails;
      if (msg.finishReason) assistantMsg.finishReason = msg.finishReason;
      if (msg.truncated) assistantMsg.truncated = true;
      if (mappedCalls.length) assistantMsg.tool_calls = mappedCalls;
      if (markAsRestored) {
        Object.defineProperty(assistantMsg, '_fromRestoredContext', { value: true, enumerable: false, configurable: true });
      }
      out.push(assistantMsg);
    }
  }
  return out;
}

function normalizeJsonSchemaNode(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(normalizeJsonSchemaNode);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'type' && typeof v === 'string') {
      out[k] = v.toLowerCase();
    } else if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = normalizeJsonSchemaNode(pv);
      }
      out[k] = props;
    } else if (k === 'items' && v && typeof v === 'object') {
      out[k] = normalizeJsonSchemaNode(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function normalizeToolsForTraining(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map(tool => {
    if (!tool || typeof tool !== 'object') return tool;
    if (tool.type === 'function' && tool.function && typeof tool.function === 'object') {
      return {
        type: 'function',
        function: {
          name: tool.function.name,
          description: tool.function.description || '',
          parameters: normalizeJsonSchemaNode(tool.function.parameters || { type: 'object', properties: {} }),
        },
      };
    }
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: normalizeJsonSchemaNode(tool.parameters || { type: 'object', properties: {} }),
      },
    };
  });
}

function toTrainingToolResult(data) {
  if (data.modelResult !== undefined && data.modelResult !== null) {
    return data.modelResult;
  }
  if (data.status === 'skipped') {
    return data.result ?? { skipped: true, reason: data.error || 'Skipped due to mid-turn user steering.' };
  }
  if (data.status === 'approval_unavailable') {
    return { error: data.error || 'Approval unavailable in non-interactive mode.' };
  }
  if (data.tool === 'shell') {
    if (data.status === 'declined') {
      return { error: data.error || 'User declined the command.' };
    }
    if (data.status === 'cancelled') {
      return { error: 'Command cancelled.', exitCode: data.exitCode ?? null, signal: data.signal ?? null };
    }
    if (data.background === true) {
      return data.result ?? {
        jobId: data.jobId ?? null,
        pid: data.pid ?? null,
        status: data.status === 'ok' ? 'running' : data.status,
        background: true,
        command: data.command ?? '',
      };
    }
    if (data.status === 'error' &&
        data.exitCode === undefined &&
        data.signal === undefined &&
        data.stdout === undefined &&
        data.stderr === undefined &&
        data.modelStdout === undefined &&
        data.modelStderr === undefined &&
        !data.timedOut) {
      return {
        error: data.error || 'Tool failed.',
        ...(data.invalidArgsError ? { invalidArgsError: data.invalidArgsError } : {}),
      };
    }
    return {
      exitCode: data.exitCode ?? null,
      signal: data.signal ?? null,
      ...(data.timedOut ? { timedOut: true } : {}),
      ...(data.error ? { error: data.error } : {}),
      stdout: data.modelStdout ?? data.stdout ?? '',
      stderr: data.modelStderr ?? data.stderr ?? '',
      ...(Array.isArray(data.backgroundJobs) && data.backgroundJobs.length ? { backgroundJobs: data.backgroundJobs } : {}),
    };
  }
  if (data.status === 'declined') {
    return { error: data.error || 'User declined the tool call.' };
  }
  if (data.status === 'cancelled') {
    return { error: data.error || 'Tool call cancelled.' };
  }
  if (data.status === 'error') {
    return {
      error: data.error || 'Tool failed.',
      ...(data.invalidArgsError ? { invalidArgsError: data.invalidArgsError } : {}),
    };
  }
  return data.result ?? {};
}

function hasNonTrivialPartStructure(parts) {
  if (!Array.isArray(parts) || !parts.length) return false;
  // Canonical order represented losslessly by `reasoning` + `content` + `tool_calls`:
  // stage 0: thought text parts -> stage 1: visible text parts -> stage 2: functionCall parts.
  let stage = 0;
  for (const part of parts) {
    if (!part || typeof part !== 'object') return true;
    const keys = Object.keys(part);
    if (part.thoughtSignature || part.inlineData || part.fileData || part.executableCode || part.codeExecutionResult) {
      return true;
    }
    if (part.thought && typeof part.text === 'string' && keys.every(k => k === 'thought' || k === 'text')) {
      if (stage > 0) return true;
      continue;
    }
    if (!part.thought && typeof part.text === 'string' && keys.every(k => k === 'text')) {
      if (stage > 1) return true;
      stage = 1;
      continue;
    }
    if (part.functionCall && keys.every(k => k === 'functionCall')) {
      stage = 2;
      continue;
    }
    return true;
  }
  return false;
}

function compactPartsForTrajectory(parts, hasToolCalls) {
  if (!Array.isArray(parts) || !parts.length) return [];
  if (!hasToolCalls) return parts;
  // Avoid duplicating large functionCall arguments (parsed or raw) when msg.tool_calls already carries them canonically.
  return parts.map(part => {
    if (!part || typeof part !== 'object' || !part.functionCall) return part;
    const { args: _omittedArgs, rawArgs: _omittedRawArgs, ...restFc } = part.functionCall;
    return {
      ...part,
      functionCall: {
        ...restFc,
        argsInToolCalls: true,
      },
    };
  });
}

function hasDistinctReasoningDetails(details, reasoning) {
  if (!Array.isArray(details) || !details.length) return false;
  let joined = '';
  for (const item of details) {
    if (!item || typeof item !== 'object') return true;
    // Preserve reasoningDetails whenever any entry carries extra structure/metadata (id, index, format, summary, encryptedBytes, etc.)
    const keys = Object.keys(item);
    if (item.summary || item.encryptedBytes || (item.type && item.type !== 'reasoning.text')) {
      return true;
    }
    if (keys.some(k => k !== 'type' && k !== 'text')) {
      return true;
    }
    if (typeof item.text === 'string') joined += item.text;
  }
  return joined !== String(reasoning || '');
}

function applyPrunedItemsToMessages(messages, prunedItems) {
  if (!Array.isArray(messages) || !Array.isArray(prunedItems) || !prunedItems.length) return;
  const attachmentRe = /\[(?:attachment:|inline )[^\]]*\]/;
  const unprunedToolMedia = messages.filter(
    m => m?.role === 'tool' && !m._mediaPrunedDone && (m._hasMediaObservation || (typeof m.content === 'string' && /"media"\s*:\s*true/.test(m.content))),
  );
  const unprunedUserMedia = messages.filter(
    m => m?.role === 'user' && !m._mediaPrunedDone && typeof m.content === 'string' && (m._hasUserMedia || m.hasMultimodalInput || attachmentRe.test(m.content)),
  );
  for (const item of prunedItems) {
    if (!item) continue;
    if (item.kind === 'inlineData' && typeof item.replacement === 'string') {
      const targetMediaIdx = Number.isInteger(item.mediaOccurrenceIndex) ? item.mediaOccurrenceIndex : null;
      let target = targetMediaIdx !== null
        ? unprunedToolMedia[targetMediaIdx] || null
        : unprunedToolMedia.find(m => !m._mediaPrunedDone) || null;
      if (target) {
        target.content = item.replacement;
        Object.defineProperty(target, '_mediaPrunedDone', { value: true, enumerable: false, configurable: true });
        continue;
      }
      target = targetMediaIdx !== null
        ? unprunedUserMedia[targetMediaIdx] || null
        : unprunedUserMedia.find(m => !m._mediaPrunedDone) || null;
      if (target) {
        target.content = attachmentRe.test(target.content)
          ? target.content.replace(attachmentRe, item.replacement)
          : `${target.content}\n${item.replacement}`.trim();
        Object.defineProperty(target, '_mediaPrunedDone', { value: true, enumerable: false, configurable: true });
      }
      continue;
    }
    if (!item.response) continue;
    let targetMsg = null;
    if (item.toolCallId) {
      const idMatches = messages.filter(m => m.role === 'tool' && m.tool_call_id === item.toolCallId);
      if (idMatches.length === 1) {
        targetMsg = idMatches[0];
      } else if (idMatches.length > 1) {
        if (Number.isInteger(item.toolOccurrenceIndex) && item.tool) {
          let occ = 0;
          for (const m of messages) {
            if (m.role === 'tool' && m.name === item.tool) {
              if (occ === item.toolOccurrenceIndex && m.tool_call_id === item.toolCallId) {
                targetMsg = m;
                break;
              }
              occ++;
            }
          }
        }
        if (!targetMsg) {
          targetMsg = idMatches.find(m => !m._toolPrunedDone && !m._prunedApplied) || idMatches[0];
        }
      }
    }
    if (!targetMsg && Number.isInteger(item.toolOccurrenceIndex) && item.tool) {
      let occ = 0;
      for (const m of messages) {
        if (m.role === 'tool' && m.name === item.tool) {
          if (occ === item.toolOccurrenceIndex) {
            targetMsg = m;
            break;
          }
          occ++;
        }
      }
    }
    if (!targetMsg && item.tool) {
      targetMsg = messages.find(m => m.role === 'tool' && m.name === item.tool && !m._toolPrunedDone && !m._prunedApplied) || null;
    }
    if (targetMsg) {
      targetMsg.content = JSON.stringify(item.response);
      targetMsg._prunedApplied = true;
      Object.defineProperty(targetMsg, '_toolPrunedDone', { value: true, enumerable: false, configurable: true });
    }
  }
  for (const m of messages) {
    delete m._prunedApplied;
    delete m._mediaPrunedApplied;
  }
}

function hasValidToolCallJsonArgs(rawArgs) {
  if (typeof rawArgs !== 'string') return false;
  try {
    const parsed = JSON.parse(rawArgs);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

function validateTrajectoryMessages(messages, tracking, { declaredToolNames = null } = {}) {
  let msgOrphanedToolResults = 0;
  let duplicateToolCalls = 0;
  let duplicateToolResults = 0;
  let missingToolResults = 0;
  let missingToolCallNames = 0;
  let invalidToolCallArgs = 0;
  let undeclaredToolCalls = 0;
  let emptyAssistantReplies = 0;
  let hasRetainedSupervision = false;
  const declaredSet = declaredToolNames instanceof Set && declaredToolNames.size ? declaredToolNames : null;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'assistant') {
      const prev = i > 0 ? messages[i - 1] : null;
      const isRecallSummary = prev?.role === 'user' && prev.content === 'Recall the summary of our earlier conversation.' && !m.tool_calls?.length;
      const isUndoAck = prev?.role === 'user' && typeof prev.content === 'string' && prev.content.startsWith('[User ran /undo');
      const isRollbackNote = typeof m.content === 'string' && /^\[Previous turn (?:was cancelled|stopped after an error)/.test(m.content) && !m.tool_calls?.length;
      const hasVisibleText = typeof m.content === 'string' && m.content.trim().length > 0;
      const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
      const hasSubstantiveOutput = hasVisibleText || hasToolCalls;
      if (!m._fromRestoredContext && !isRecallSummary && !isUndoAck && !isRollbackNote) {
        if (hasSubstantiveOutput) {
          hasRetainedSupervision = true;
        }
        if (!hasToolCalls && !hasVisibleText) {
          emptyAssistantReplies++;
        }
      }
      if (hasToolCalls) {
        const expectedCounts = new Map();
        const expectedNames = new Map();
        for (const tc of m.tool_calls) {
          const tcName = typeof tc?.function?.name === 'string' ? tc.function.name.trim() : '';
          if (!tcName) missingToolCallNames++;
          if (tcName && declaredSet && !declaredSet.has(tcName)) undeclaredToolCalls++;
          if (tc?.invalidArgsError || !hasValidToolCallJsonArgs(tc?.function?.arguments)) {
            invalidToolCallArgs++;
          }
          if (!tc?.id) {
            missingToolResults++;
            continue;
          }
          const prevCount = expectedCounts.get(tc.id) || 0;
          if (prevCount > 0) duplicateToolCalls++;
          expectedCounts.set(tc.id, prevCount + 1);
          if (tcName) expectedNames.set(tc.id, tcName);
        }
        let j = i + 1;
        const seenCounts = new Map();
        while (j < messages.length && messages[j]?.role === 'tool') {
          const tid = messages[j].tool_call_id;
          const tname = messages[j].name;
          if (!tid || !expectedCounts.has(tid)) {
            msgOrphanedToolResults++;
          } else if (expectedNames.has(tid) && tname !== expectedNames.get(tid)) {
            msgOrphanedToolResults++;
          } else {
            const seen = seenCounts.get(tid) || 0;
            if (seen >= expectedCounts.get(tid)) {
              duplicateToolResults++;
              msgOrphanedToolResults++;
            } else {
              seenCounts.set(tid, seen + 1);
            }
          }
          j++;
        }
        for (const [id, expected] of expectedCounts.entries()) {
          const seen = seenCounts.get(id) || 0;
          if (seen < expected) missingToolResults += (expected - seen);
        }
        i = j - 1;
      }
    } else if (m.role === 'tool') {
      msgOrphanedToolResults++;
    }
  }

  const orphanedToolResults = Math.max(msgOrphanedToolResults, tracking.orphanedToolResults || 0);
  const totalDuplicateToolCalls = Math.max(duplicateToolCalls, tracking.duplicateToolCalls || 0);
  const totalDuplicateToolResults = Math.max(duplicateToolResults, tracking.duplicateToolResults || 0);
  const totalMissingToolResults = Math.max(missingToolResults, tracking.missingToolResults || 0);
  const totalMissingToolCallNames = Math.max(missingToolCallNames, tracking.missingToolCallNames || 0);
  const totalInvalidToolCallArgs = Math.max(invalidToolCallArgs, tracking.invalidToolCallArgs || 0);
  const totalUndeclaredToolCalls = Math.max(undeclaredToolCalls, tracking.undeclaredToolCalls || 0);
  const hasSequenceGap = Boolean(tracking.hasSequenceGap || tracking.missingSessionStart);
  const hadTornLines = Boolean(tracking.hadTornLines);
  const structurallyValid = orphanedToolResults === 0 &&
    totalDuplicateToolCalls === 0 &&
    totalDuplicateToolResults === 0 &&
    totalMissingToolResults === 0 &&
    totalMissingToolCallNames === 0 &&
    totalInvalidToolCallArgs === 0 &&
    totalUndeclaredToolCalls === 0 &&
    emptyAssistantReplies === 0 &&
    !hasSequenceGap &&
    !hadTornLines;
  return {
    orphanedToolResults,
    duplicateToolCalls: totalDuplicateToolCalls,
    duplicateToolResults: totalDuplicateToolResults,
    missingToolResults: totalMissingToolResults,
    missingToolCallNames: totalMissingToolCallNames,
    invalidToolCallArgs: totalInvalidToolCallArgs,
    undeclaredToolCalls: totalUndeclaredToolCalls,
    emptyAssistantReplies,
    hasSequenceGap,
    hadTornLines,
    hasRetainedSupervision,
    structurallyValid,
  };
}

function computeTrajectorySignals(segment, tracking) {
  const declaredToolNames = Array.isArray(segment.tools) && segment.tools.length
    ? new Set(segment.tools.map(t => t?.function?.name || t?.name).filter(Boolean))
    : null;
  const structure = validateTrajectoryMessages(segment.messages || [], tracking, { declaredToolNames });
  const hasAnyFileChanges = segment.stats.filesChanged > 0 ||
    segment.fileChanges.some(fc => {
      if (Array.isArray(fc?.files) && fc.files.length > 0) {
        return fc.files.some(f => f && f.change !== 'unchanged');
      }
      return (Number(fc?.summary?.total) || 0) > 0;
    }) ||
    (tracking.effectiveEditSuccesses ?? segment.stats.editSuccesses) > 0;
  const exactCompacted = tracking.exactRetainedMinSeq >= 0;
  const hasRetainedFileChanges = exactCompacted
    ? (tracking.lastEditSeq >= tracking.exactRetainedMinSeq && hasAnyFileChanges)
    : hasAnyFileChanges;
  const verificationRetained = exactCompacted
    ? (tracking.lastVerificationSeq >= tracking.exactRetainedMinSeq)
    : true;
  const hasFileChanges = hasRetainedFileChanges;
  const hasOnlyNoOpEdits = Boolean((tracking.editNoOps || 0) > 0 && !hasFileChanges);
  const hasTruncatedShellOutput = Boolean(tracking.hasTruncatedShellOutput);
  const hasMissingOrTruncatedDiff = Boolean(tracking.hasMissingOrTruncatedDiff);
  const bgExits = Array.isArray(tracking.backgroundExits) ? tracking.backgroundExits : [];
  const bgLaunches = Array.isArray(tracking.backgroundLaunches) ? tracking.backgroundLaunches : [];
  let hasUnverifiedBackgroundJob = Boolean(tracking.hasFailedBackgroundJob);
  if (!hasUnverifiedBackgroundJob && bgExits.some(bg => bg.status !== 'exited' || bg.exitCode !== 0)) {
    hasUnverifiedBackgroundJob = true;
  }
  if (!hasUnverifiedBackgroundJob && bgLaunches.length > 0) {
    for (const launch of bgLaunches) {
      const matchedExit = bgExits.find(bg => {
        if (bg.seq <= launch.seq) return false;
        if (launch.jobId && bg.jobId && launch.jobId !== bg.jobId) return false;
        if (launch.jobId && bg.jobId && launch.jobId === bg.jobId) {
          return !launch.callId || !bg.originCallId || launch.callId === bg.originCallId;
        }
        return Boolean(launch.callId && bg.originCallId && launch.callId === bg.originCallId);
      });
      if (!matchedExit || matchedExit.status !== 'exited' || matchedExit.exitCode !== 0) {
        hasUnverifiedBackgroundJob = true;
        break;
      }
    }
  }
  const hasFailedBackgroundJob = Boolean(tracking.hasFailedBackgroundJob);
  const hasBadAnnotation = segment.annotations.some(a => String(a.label || '').toLowerCase() === 'bad');
  const verifiedAfterLastEdit = hasFileChanges
    ? (verificationRetained && tracking.lastVerificationSeq > tracking.lastEditSeq && tracking.lastVerificationPassed && !hasFailedBackgroundJob && !hasUnverifiedBackgroundJob)
    : (!hasOnlyNoOpEdits && verificationRetained && tracking.lastVerificationPassed && !hasFailedBackgroundJob && !hasUnverifiedBackgroundJob);
  const firstTryEditRate = tracking.editAttempts > 0
    ? Number((tracking.editSuccesses / tracking.editAttempts).toFixed(3))
    : null;
  const reviewVerdicts = segment.reviews.map(r => r.verdict).filter(Boolean);
  const finalReviewVerdict = reviewVerdicts.length ? reviewVerdicts.at(-1) : null;
  const hasTrackedEdit = tracking.lastEditSeq >= 0;
  const lgtmRetained = exactCompacted ? (tracking.lastLgtmSeq >= tracking.exactRetainedMinSeq) : true;
  const lgtmCoversLastEdit = !hasTrackedEdit
    ? true
    : tracking.lastLgtmHasExplicitCoverage
      ? (tracking.lastEditTurnId !== null && tracking.lastLgtmTurnIds.has(tracking.lastEditTurnId))
      : (tracking.lastLgtmEffectiveSeq > tracking.lastEditSeq);
  const lgtmAfterLastEdit = finalReviewVerdict === 'lgtm' &&
    lgtmRetained &&
    (!hasFileChanges || (tracking.lastLgtmSeq > tracking.lastEditSeq && lgtmCoversLastEdit));
  const resolvedByReview = reviewVerdicts.includes('issues') && lgtmAfterLastEdit;
  const hadSteer = segment.stats.steers > 0;
  const hadUndo = segment.stats.undos > 0;
  const hadCancel = segment.stats.cancelledTurns > 0;
  const hadDeclinedTool = segment.stats.declinedToolCalls > 0;
  const hadTruncation = segment.stats.truncatedResponses > 0;
  const hadLoopGuard = segment.stats.loopGuards > 0;
  const hadIncompleteTurn = (segment.stats.incompleteTurns || 0) > 0 || (segment.stats.maxRoundsTurns || 0) > 0;
  const hadAuditPause = Boolean(tracking.hadAuditPause);
  const missingResumedContext = Boolean(tracking.missingResumedContext);
  const hasMultimodalInput = Boolean(tracking.hasMultimodalInput);
  const hasMultimodalObservation = Boolean(tracking.hasMultimodalObservation);
  const hasTruncatedAuditObservation = Boolean(tracking.hasTruncatedAuditObservation);
  const {
    orphanedToolResults,
    duplicateToolCalls,
    duplicateToolResults,
    missingToolResults,
    invalidToolCallArgs,
    undeclaredToolCalls,
    emptyAssistantReplies,
    hasSequenceGap,
    hadTornLines,
    hasRetainedSupervision,
    structurallyValid,
  } = structure;
  const hadSubagentTruncation = Boolean(tracking.hadSubagentTruncation);
  const hadSubagentIncomplete = Boolean(tracking.hadSubagentIncomplete);
  const textOnlyComplete = !hasMultimodalInput &&
    !hasMultimodalObservation &&
    !hasTruncatedAuditObservation &&
    !hasTruncatedShellOutput &&
    !hasMissingOrTruncatedDiff &&
    !hasUnverifiedBackgroundJob &&
    !hadAuditPause &&
    !hadTruncation &&
    !hadCancel &&
    segment.stats.failedTurns === 0 &&
    !hadIncompleteTurn &&
    !missingResumedContext &&
    !hadSubagentTruncation &&
    !hadSubagentIncomplete &&
    structurallyValid &&
    hasRetainedSupervision;
  const goodAnnotations = segment.annotations.filter(a => String(a.label || '').toLowerCase() === 'good');
  const goodCoversNoEditSegment = !hasBadAnnotation &&
    !hasOnlyNoOpEdits &&
    goodAnnotations.length > 0 &&
    (
      goodAnnotations.some(a => a.turnId === null || a.turnId === undefined) ||
      segment.stats.completedTurns <= 1 ||
      (Array.isArray(segment.turnIds) && segment.turnIds.length > 0 && segment.turnIds.every(tid => goodAnnotations.some(a => a.turnId === tid)))
    );

  let tier = 'silver';
  if (segment.stats.completedTurns === 0 || (segment.stats.failedTurns > 0 && segment.stats.completedTurns === 0)) {
    tier = 'failed';
  } else if (
    structurallyValid &&
    hasRetainedSupervision &&
    finalReviewVerdict !== 'issues' &&
    !hasOnlyNoOpEdits &&
    !hadUndo &&
    !hadCancel &&
    !hadDeclinedTool &&
    !hadTruncation &&
    !hadLoopGuard &&
    !hadSubagentTruncation &&
    !hadSubagentIncomplete &&
    !hadIncompleteTurn &&
    !hadAuditPause &&
    !missingResumedContext &&
    !hasMultimodalInput &&
    !hasMultimodalObservation &&
    !hasTruncatedAuditObservation &&
    !hasTruncatedShellOutput &&
    !hasMissingOrTruncatedDiff &&
    !hasFailedBackgroundJob &&
    !hasUnverifiedBackgroundJob &&
    !hasBadAnnotation &&
    segment.stats.failedTurns === 0 &&
    (lgtmAfterLastEdit || (hasFileChanges && verifiedAfterLastEdit) || (!hasFileChanges && !hadSteer && goodCoversNoEditSegment))
  ) {
    tier = 'gold';
  } else if (
    !structurallyValid ||
    !hasRetainedSupervision ||
    hadUndo ||
    hadSteer ||
    hadDeclinedTool ||
    hadTruncation ||
    hadSubagentTruncation ||
    hadSubagentIncomplete ||
    hadLoopGuard ||
    hadIncompleteTurn ||
    hadAuditPause ||
    missingResumedContext ||
    hasFailedBackgroundJob ||
    hasUnverifiedBackgroundJob ||
    hasBadAnnotation ||
    finalReviewVerdict === 'issues'
  ) {
    tier = 'mixed';
  }

  return {
    hasFileChanges,
    hasOnlyNoOpEdits,
    verifiedAfterLastEdit,
    lgtmAfterLastEdit,
    lastVerificationCommand: tracking.lastVerificationCommand || null,
    firstTryEditRate,
    reviewVerdicts,
    finalReviewVerdict,
    resolvedByReview,
    hadSteer,
    hadUndo,
    hadCancel,
    hadDeclinedTool,
    hadTruncation,
    hadLoopGuard,
    hadIncompleteTurn,
    hadAuditPause,
    missingResumedContext,
    hasMultimodalInput,
    hasMultimodalObservation,
    hasTruncatedAuditObservation,
    hasTruncatedShellOutput,
    hasMissingOrTruncatedDiff,
    hasFailedBackgroundJob,
    hasUnverifiedBackgroundJob,
    hadSubagentTruncation,
    hadSubagentIncomplete,
    orphanedToolResults,
    duplicateToolCalls,
    duplicateToolResults,
    missingToolResults,
    invalidToolCallArgs,
    undeclaredToolCalls,
    emptyAssistantReplies,
    hasSequenceGap,
    hadTornLines,
    hasRetainedSupervision,
    structurallyValid,
    textOnlyComplete,
    tier,
  };
}

export function parseSemver(version) {
  const s = String(version || '').trim().replace(/^v/i, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

export function compareSemver(a, b) {
  const pa = typeof a === 'object' && a !== null ? a : parseSemver(a);
  const pb = typeof b === 'object' && b !== null ? b : parseSemver(b);
  if (!pa || !pb) return NaN;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (!aPre.length && !bPre.length) return 0;
  if (!aPre.length) return 1;
  if (!bPre.length) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff;
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function normalizeContextMode(value, flagName = 'contextMode') {
  if (value === undefined) return 'full';
  if (typeof value !== 'string') {
    throw Error(`Invalid ${flagName} (${JSON.stringify(value)}). Use "full" or "exact".`);
  }
  const normalized = value.trim().toLowerCase();
  if (normalized !== 'full' && normalized !== 'exact') {
    throw Error(`Invalid ${flagName} "${value}". Use "full" or "exact".`);
  }
  return normalized;
}

function buildTrajectoriesForSession(events, { contextMode = 'full', tornLines = 0 } = {}) {
  const normalizedContextMode = normalizeContextMode(contextMode, 'contextMode');
  const exactContext = normalizedContextMode === 'exact';
  const fileHadTornLines = Number(tornLines) > 0;
  const trajectories = [];
  let sessionMeta = {
    sessionId: null,
    appVersion: null,
    sanitizationVersion: null,
    provider: null,
    model: null,
    effort: null,
    environment: null,
    baseline: null,
    resumedFrom: null,
    systemInstruction: null,
    tools: [],
  };
  let segmentIndex = 0;
  let segment = null;
  let tracking = null;
  let eventSeq = 0;
  let prevNumericSeq = null;
  let sawSessionBoundary = false;
  const callIdMap = new Map();
  const declaredCallIds = new Set();
  const toolMessageByKey = new Map();
  let pendingRoundTools = [];
  let pendingRoundKey = null;
  let expectedRoundKey = null;
  let expectedRoundCallCount = 0;
  let expectedRoundCallIds = null;
  let expectedRoundCallNames = null;
  let expectedRoundHadDuplicateIds = false;
  let roundHadStructuralError = false;
  let activeTurnId = null;
  let activeTurnStartMsgIdx = -1;
  let activeTurnUserText = null;
  let lastCompletedToolRoundMsgLen = -1;
  let preTurnCheckpoint = null;
  let preTurnExactRetainedMinSeq = -1;
  let lastCompletedToolRoundCheckpoint = null;

  function stampEventSeq(msg, seq) {
    if (msg && typeof msg === 'object' && typeof seq === 'number') {
      Object.defineProperty(msg, '_eventSeq', { value: seq, enumerable: false, configurable: true });
    }
    return msg;
  }

  function cloneReplayMessages(messages) {
    return messages.map(m => {
      const copy = { ...m };
      if (m._hasMediaObservation) Object.defineProperty(copy, '_hasMediaObservation', { value: true, enumerable: false, configurable: true, writable: true });
      if (m._mediaPrunedDone) Object.defineProperty(copy, '_mediaPrunedDone', { value: true, enumerable: false, configurable: true });
      if (m._toolPrunedDone) Object.defineProperty(copy, '_toolPrunedDone', { value: true, enumerable: false, configurable: true });
      if (m._status) Object.defineProperty(copy, '_status', { value: m._status, enumerable: false, configurable: true });
      if (m._fromRestoredContext) Object.defineProperty(copy, '_fromRestoredContext', { value: true, enumerable: false, configurable: true });
      if (typeof m._eventSeq === 'number') Object.defineProperty(copy, '_eventSeq', { value: m._eventSeq, enumerable: false, configurable: true });
      return copy;
    });
  }

  function isStrictCompleteToolRound(assistantMsg, toolMsgs) {
    if (!assistantMsg || !Array.isArray(assistantMsg.tool_calls) || !assistantMsg.tool_calls.length) return false;
    if (!Array.isArray(toolMsgs) || toolMsgs.length !== assistantMsg.tool_calls.length) return false;
    const expectedIds = new Map();
    for (const tc of assistantMsg.tool_calls) {
      const tcName = typeof tc?.function?.name === 'string' ? tc.function.name.trim() : '';
      if (!tc?.id || !tcName || expectedIds.has(tc.id)) return false;
      expectedIds.set(tc.id, tcName);
    }
    const seenIds = new Set();
    for (const tm of toolMsgs) {
      if (!tm || tm.role !== 'tool' || tm._status === 'cancelled') return false;
      const tid = tm.tool_call_id;
      if (!tid || !expectedIds.has(tid) || seenIds.has(tid)) return false;
      const expectedName = expectedIds.get(tid);
      if (expectedName && tm.name !== expectedName) return false;
      seenIds.add(tid);
    }
    return seenIds.size === expectedIds.size;
  }

  function flushPendingRoundTools({ allowMissingOnRollback = false } = {}) {
    if (!segment) return;
    const hasPending = pendingRoundTools.length > 0;
    const hasExpected = Boolean(expectedRoundCallIds && expectedRoundCallIds.size > 0);
    if (!hasPending && !hasExpected) return;
    pendingRoundTools.sort((a, b) => (a.callIndex - b.callIndex) || (a.seq - b.seq));
    const count = pendingRoundTools.length;
    const hadCancelled = pendingRoundTools.some(item => item.status === 'cancelled');
    const seenRoundIds = new Map();
    let allExpectedMatched = Boolean(
      hasExpected &&
      !expectedRoundHadDuplicateIds &&
      !roundHadStructuralError &&
      count === expectedRoundCallCount,
    );
    for (const item of pendingRoundTools) {
      segment.messages.push(item.msg);
      const tid = item.msg?.tool_call_id;
      const tname = item.msg?.name;
      if (hasExpected) {
        if (!tid || !expectedRoundCallIds.has(tid)) {
          allExpectedMatched = false;
        } else if (expectedRoundCallNames?.has(tid) && tname && tname !== expectedRoundCallNames.get(tid)) {
          allExpectedMatched = false;
        } else {
          const prevSeen = seenRoundIds.get(tid) || 0;
          if (prevSeen >= expectedRoundCallIds.get(tid)) {
            if (tracking) tracking.duplicateToolResults++;
            allExpectedMatched = false;
          } else {
            seenRoundIds.set(tid, prevSeen + 1);
          }
        }
      }
    }
    if (hasExpected) {
      for (const [id, expected] of expectedRoundCallIds.entries()) {
        const seen = seenRoundIds.get(id) || 0;
        if (seen < expected) {
          if (!hadCancelled && !allowMissingOnRollback && tracking) tracking.missingToolResults += (expected - seen);
          allExpectedMatched = false;
        }
      }
    }
    if (!hadCancelled && allExpectedMatched) {
      lastCompletedToolRoundMsgLen = segment.messages.length;
      if (exactContext) {
        lastCompletedToolRoundCheckpoint = cloneReplayMessages(segment.messages);
      }
    }
    pendingRoundTools = [];
    pendingRoundKey = null;
    expectedRoundKey = null;
    expectedRoundCallCount = 0;
    expectedRoundCallIds = null;
    expectedRoundCallNames = null;
    expectedRoundHadDuplicateIds = false;
    roundHadStructuralError = false;
  }

  function recomputeLastCompletedToolRoundMsgLen(messages, turnStartIdx) {
    if (turnStartIdx < 0 || !Array.isArray(messages)) return -1;
    let lastValidEnd = -1;
    for (let i = turnStartIdx; i < messages.length; i++) {
      const m = messages[i];
      if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        let j = i + 1;
        const roundToolMsgs = [];
        while (j < messages.length && messages[j]?.role === 'tool') {
          roundToolMsgs.push(messages[j]);
          j++;
        }
        if (isStrictCompleteToolRound(m, roundToolMsgs)) {
          if (j < messages.length && messages[j]?.role === 'user' && messages[j]?.steered) {
            j++;
          }
          lastValidEnd = j;
        }
        i = j - 1;
      }
    }
    return lastValidEnd;
  }

  function recordConvertedTruncationStats(convertedMsgs) {
    if (!segment || !Array.isArray(convertedMsgs)) return;
    for (const m of convertedMsgs) {
      if (m?.role === 'user' && (m._hasUserMedia || m.hasMultimodalInput)) {
        tracking.hasMultimodalInput = true;
      }
      if (m?._hasMediaObservation) {
        tracking.hasMultimodalObservation = true;
      }
      if (m?._auditContentTruncated) {
        tracking.hasTruncatedAuditObservation = true;
      }
      if (m?.role !== 'assistant') continue;
      if (m.truncated || (Array.isArray(m.tool_calls) && m.tool_calls.some(tc => tc?.rawTruncated))) {
        segment.stats.truncatedResponses++;
      }
    }
  }

  function startSegment() {
    const messages = [];
    if (sessionMeta.systemInstruction) {
      messages.push({ role: 'system', content: sessionMeta.systemInstruction });
    }
    callIdMap.clear();
    toolMessageByKey.clear();
    pendingRoundTools = [];
    pendingRoundKey = null;
    expectedRoundCallCount = 0;
    activeTurnStartMsgIdx = -1;
    activeTurnUserText = null;
    lastCompletedToolRoundMsgLen = -1;
    preTurnCheckpoint = null;
    preTurnExactRetainedMinSeq = -1;
    lastCompletedToolRoundCheckpoint = null;
    tracking = {
      lastEditSeq: -1,
      lastEditTurnId: null,
      lastVerificationSeq: -1,
      lastVerificationPassed: false,
      lastVerificationCommand: null,
      lastLgtmSeq: -1,
      lastLgtmEffectiveSeq: -1,
      lastLgtmHasExplicitCoverage: false,
      lastLgtmTurnIds: new Set(),
      pendingReviewRequests: [],
      editAttempts: 0,
      editSuccesses: 0,
      effectiveEditSuccesses: 0,
      editNoOps: 0,
      hadAuditPause: false,
      missingResumedContext: false,
      hasMultimodalInput: false,
      hasMultimodalObservation: false,
      hasTruncatedAuditObservation: false,
      hasTruncatedShellOutput: false,
      hasMissingOrTruncatedDiff: false,
      hasFailedBackgroundJob: false,
      backgroundLaunches: [],
      backgroundExits: [],
      hadSubagentTruncation: false,
      hadSubagentIncomplete: false,
      orphanedToolResults: 0,
      duplicateToolCalls: 0,
      duplicateToolResults: 0,
      missingToolResults: 0,
      missingToolCallNames: 0,
      invalidToolCallArgs: 0,
      exactRetainedMinSeq: -1,
      missingSessionStart: false,
      hasSequenceGap: false,
      hadTornLines: fileHadTornLines,
      hasKnownCost: false,
    };
    segment = {
      schema: trajectorySchemaVersion,
      contextMode: normalizedContextMode,
      sessionId: sessionMeta.sessionId,
      appVersion: sessionMeta.appVersion,
      sanitizationVersion: sessionMeta.sanitizationVersion,
      segmentIndex: segmentIndex++,
      startedAt: null,
      endedAt: null,
      turnIds: [],
      provider: sessionMeta.provider,
      environment: sessionMeta.environment,
      baseline: sessionMeta.baseline,
      resumedFrom: sessionMeta.resumedFrom,
      model: sessionMeta.model,
      effort: sessionMeta.effort,
      tools: normalizeToolsForTraining(sessionMeta.tools),
      messages,
      fileChanges: [],
      netPatches: [],
      reviews: [],
      subagentTraces: [],
      backgroundEvents: [],
      compressions: [],
      prunings: [],
      undos: [],
      plan: [],
      annotations: [],
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
        cachedTokens: 0,
        costUsd: 0,
        modelDurationMs: 0,
        auxiliaryCalls: 0,
      },
      stats: {
        turns: 0,
        completedTurns: 0,
        failedTurns: 0,
        cancelledTurns: 0,
        maxRoundsTurns: 0,
        incompleteTurns: 0,
        modelCalls: 0,
        modelErrors: 0,
        retries: 0,
        truncatedResponses: 0,
        loopGuards: 0,
        toolCalls: 0,
        shellCalls: 0,
        shellSuccesses: 0,
        shellFailures: 0,
        backgroundShellCalls: 0,
        declinedShellCalls: 0,
        declinedToolCalls: 0,
        editCalls: 0,
        editSuccesses: 0,
        editNoOps: 0,
        editFailures: 0,
        steers: 0,
        undos: 0,
        prunings: 0,
        fileChangeEvents: 0,
        filesChanged: 0,
      },
      signals: null,
    };
  }

  function finalizeSegment() {
    if (!segment || segment.stats.turns === 0) return;
    flushPendingRoundTools();
    segment.stats.incompleteTurns = Math.max(
      0,
      segment.stats.turns -
        segment.stats.completedTurns -
        segment.stats.failedTurns -
        segment.stats.cancelledTurns -
        segment.stats.maxRoundsTurns,
    );
    segment.usage.costUsd = tracking.hasKnownCost ? Number(segment.usage.costUsd.toFixed(6)) : null;
    segment.signals = computeTrajectorySignals(segment, tracking);
    trajectories.push(segment);
    segment = null;
  }

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    eventSeq++;
    const { type, data = {}, ts } = event;
    if (type !== 'session.start') {
      if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
        if (prevNumericSeq === null) {
          if (event.seq > 1 && tracking) tracking.hasSequenceGap = true;
        } else if (event.seq !== prevNumericSeq + 1 && tracking) {
          tracking.hasSequenceGap = true;
        }
        prevNumericSeq = event.seq;
      } else if (prevNumericSeq !== null && tracking) {
        tracking.hasSequenceGap = true;
      }
    }

    if (type === 'session.start') {
      finalizeSegment();
      sawSessionBoundary = true;
      prevNumericSeq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : null;
      declaredCallIds.clear();
      sessionMeta = {
        sessionId: event.sessionId || null,
        appVersion: data.appVersion || null,
        sanitizationVersion: data.sanitizationVersion ?? null,
        provider: data.provider || null,
        model: data.model || null,
        effort: data.effort || null,
        environment: data.environment || null,
        baseline: null,
        resumedFrom: data.resumedFrom || null,
        systemInstruction: data.systemInstruction || null,
        tools: Array.isArray(data.tools) ? data.tools : [],
      };
      segmentIndex = 0;
      startSegment();
      if (prevNumericSeq !== null && prevNumericSeq > 1) {
        tracking.hasSequenceGap = true;
      }
      segment.startedAt = ts || null;
      if (data.resumedFrom) {
        if (data.resumedFrom.pausedContentOmitted || data.pausedContentOmitted) {
          tracking.hadAuditPause = true;
        }
        if (Array.isArray(data.restoredContents) && data.restoredContents.length) {
          const restoredMsgs = convertGeminiContentsToTrainingMessages(data.restoredContents, 'resumed', { markAsRestored: true });
          recordConvertedTruncationStats(restoredMsgs);
          segment.messages.push(...restoredMsgs);
        } else if ((data.resumedFrom.turnsRestored ?? 1) > 0 || data.resumedFrom.hadSummary) {
          tracking.missingResumedContext = true;
        }
      }
      continue;
    }

    if (!segment) {
      sessionMeta.sessionId = event.sessionId || sessionMeta.sessionId;
      startSegment();
      if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
        if (event.seq > 1) tracking.hasSequenceGap = true;
        if (!sawSessionBoundary) tracking.missingSessionStart = true;
      }
      segment.startedAt = ts || null;
    }

    if (type === 'audit.paused') {
      tracking.hadAuditPause = true;
      continue;
    }

    if (type === 'workspace.baseline') {
      sessionMeta.baseline = data;
      segment.baseline = data;
      continue;
    }

    if (type === 'file.changes') {
      segment.stats.fileChangeEvents++;
      const filesArr = Array.isArray(data.files) ? data.files : [];
      const mutatedFiles = filesArr.filter(f => f && f.change !== 'unchanged');
      const summaryTotal = Number(data?.summary?.total) || 0;
      const truncatedFileList = Boolean(
        data.truncatedFiles ||
        data.summary?.truncatedFiles ||
        data.beforeTruncated ||
        data.afterTruncated,
      ) || (filesArr.length > 0 && summaryTotal > filesArr.length);
      const changedFilesCount = filesArr.length > 0
        ? (truncatedFileList ? Math.max(mutatedFiles.length, summaryTotal) : mutatedFiles.length)
        : summaryTotal;
      segment.stats.filesChanged += changedFilesCount;
      if (changedFilesCount > 0) {
        tracking.lastEditSeq = eventSeq;
        const editTurnId = event.turnId ?? activeTurnId;
        tracking.lastEditTurnId = (typeof editTurnId === 'number' && Number.isFinite(editTurnId)) ? editTurnId : null;
      }
      if (
        Boolean(data.diffTruncated) ||
        truncatedFileList ||
        filesArr.some(f => f && (
          f.diffTruncated === true ||
          f.tooLarge === true ||
          f.beforeTooLarge === true ||
          f.afterTooLarge === true ||
          f.incompleteSnapshot === true ||
          f.redacted === true ||
          f.diff === null
        ))
      ) {
        tracking.hasMissingOrTruncatedDiff = true;
      }
      const editTurnId = event.turnId ?? activeTurnId;
      segment.fileChanges.push({
        ts: ts || null,
        turnId: editTurnId ?? null,
        round: event.round ?? null,
        callIndex: event.callIndex ?? null,
        tool: data.tool || 'shell',
        callId: data.callId || null,
        command: data.command ?? null,
        mode: data.mode || null,
        git: data.git || null,
        summary: data.summary || null,
        files: filesArr,
        totalDiffBytes: data.totalDiffBytes ?? 0,
        diffTruncated: Boolean(data.diffTruncated),
      });
      continue;
    }

    if (type === 'turn.patch') {
      if (data.pausedContentOmitted || (Number(data.pausedFilesOmitted) || 0) > 0) {
        tracking.hadAuditPause = true;
      }
      const patchFilesArr = Array.isArray(data.files) ? data.files : [];
      const patchTruncatedList = Boolean(
        data.truncatedFiles ||
        data.summary?.truncatedFiles ||
        data.beforeTruncated ||
        data.afterTruncated,
      ) || (patchFilesArr.length > 0 && (Number(data.totalFiles) || 0) > patchFilesArr.length);
      if (
        Boolean(data.diffTruncated) ||
        patchTruncatedList ||
        patchFilesArr.some(f => f && (
          f.diffTruncated === true ||
          f.tooLarge === true ||
          f.beforeTooLarge === true ||
          f.afterTooLarge === true ||
          f.incompleteSnapshot === true ||
          f.redacted === true ||
          f.diff === null
        ))
      ) {
        tracking.hasMissingOrTruncatedDiff = true;
      }
      segment.netPatches.push({
        ts: ts || null,
        turnId: event.turnId ?? null,
        files: patchFilesArr,
        totalFiles: data.totalFiles ?? 0,
        totalDiffBytes: data.totalDiffBytes ?? 0,
        diffTruncated: Boolean(data.diffTruncated),
      });
      continue;
    }

    if (type === 'subagent.trace') {
      if (data.pausedContentOmitted) {
        tracking.hadAuditPause = true;
      }
      const subUsage = data.usage && typeof data.usage === 'object' ? data.usage : null;
      if (subUsage) {
        segment.usage.inputTokens += Number(subUsage.inputTokens ?? subUsage.promptTokenCount ?? 0) || 0;
        segment.usage.outputTokens += Number(subUsage.outputTokens ?? subUsage.candidatesTokenCount ?? 0) || 0;
        segment.usage.thoughtTokens += Number(subUsage.thoughtTokens ?? subUsage.thoughtsTokenCount ?? 0) || 0;
        segment.usage.cachedTokens += Number(subUsage.cachedTokens ?? subUsage.cachedContentTokenCount ?? 0) || 0;
        if (typeof subUsage.costUsd === 'number' && Number.isFinite(subUsage.costUsd)) {
          segment.usage.costUsd += subUsage.costUsd;
          tracking.hasKnownCost = true;
        }
      }
      const subMessages = Array.isArray(data.messages) ? data.messages : [];
      const subTools = Array.isArray(data.tools) ? normalizeToolsForTraining(data.tools) : [];
      const subDeclared = subTools.length ? new Set(subTools.map(t => t?.function?.name || t?.name).filter(Boolean)) : null;
      const subValidation = subMessages.length
        ? validateTrajectoryMessages(subMessages, {}, { declaredToolNames: subDeclared })
        : { structurallyValid: true, undeclaredToolCalls: 0 };
      const subPendingCalls = Number(data.pendingCallsCount) || 0;
      const subTruncated = Boolean(data.truncated) ||
        data.status === 'max_rounds' ||
        subPendingCalls > 0 ||
        subMessages.some(m => m?.role === 'assistant' && (m?.truncated || (Array.isArray(m.tool_calls) && m.tool_calls.some(tc => tc?.rawTruncated))));
      const subIncomplete = subTruncated ||
        data.status === 'error' ||
        data.status === 'cancelled' ||
        !subValidation.structurallyValid;
      if (subTruncated) tracking.hadSubagentTruncation = true;
      if (subIncomplete) tracking.hadSubagentIncomplete = true;
      const subEvents = Array.isArray(data.events) ? data.events : [];
      const subHasMedia = Boolean(
        data.hasMultimodalObservation ||
        data.hasMultimodalInput ||
        subEvents.some(se => se?.data && (
          se.data.hasMultimodalObservation ||
          se.data.hasMultimodalInput ||
          se.data.media === true ||
          se.data.result?.media === true
        )) ||
        subMessages.some(sm => (
          sm?._hasMediaObservation ||
          sm?._hasUserMedia ||
          (typeof sm?.content === 'string' && omittedAuditMediaPattern.test(sm.content))
        )),
      );
      if (subHasMedia) {
        tracking.hasMultimodalObservation = true;
      }
      const subTurnId = event.turnId ?? activeTurnId ?? 0;
      const subRound = event.round ?? 0;
      const subCallIndex = event.callIndex ?? null;
      const resolvedParentCallId = data.parentCallId ||
        (subCallIndex !== null ? callIdMap.get(`${subTurnId}:${subRound}:${subCallIndex}`) : null) ||
        null;
      segment.subagentTraces.push({
        ts: ts || null,
        turnId: event.turnId ?? null,
        round: event.round ?? null,
        callIndex: subCallIndex,
        parentSessionId: data.parentSessionId || event.sessionId || segment.sessionId || null,
        parentTurnId: data.parentTurnId ?? event.turnId ?? null,
        parentRound: data.parentRound ?? event.round ?? null,
        parentCallId: resolvedParentCallId,
        tool: data.tool || 'delegate_explore',
        model: data.model || null,
        question: data.question || '',
        path: data.path || '.',
        status: data.status || 'completed',
        ...(data.error ? { error: data.error } : {}),
        ...(subPendingCalls ? { pendingCallsCount: subPendingCalls } : {}),
        ...(subTruncated ? { truncated: true } : {}),
        ...(subIncomplete ? { incomplete: true } : {}),
        ...(subValidation.undeclaredToolCalls ? { undeclaredToolCalls: subValidation.undeclaredToolCalls } : {}),
        structurallyValid: subValidation.structurallyValid,
        rounds: data.rounds ?? 0,
        toolCalls: data.toolCalls ?? 0,
        durationMs: data.durationMs ?? null,
        usage: subUsage,
        ...(subTools.length ? { tools: subTools } : {}),
        messages: subMessages,
        ...(Array.isArray(data.events) ? { events: data.events } : {}),
      });
      continue;
    }

    if (type === 'model.auxiliary') {
      segment.usage.auxiliaryCalls++;
      const u = data.usage && typeof data.usage === 'object' ? data.usage : null;
      if (u) {
        segment.usage.inputTokens += Number(u.promptTokenCount ?? u.inputTokens ?? 0) || 0;
        segment.usage.outputTokens += Number(u.candidatesTokenCount ?? u.outputTokens ?? 0) || 0;
        segment.usage.thoughtTokens += Number(u.thoughtsTokenCount ?? u.thoughtTokens ?? 0) || 0;
        segment.usage.cachedTokens += Number(u.cachedContentTokenCount ?? u.cachedTokens ?? 0) || 0;
        if (typeof u.costUsd === 'number' && Number.isFinite(u.costUsd)) {
          segment.usage.costUsd += u.costUsd;
          tracking.hasKnownCost = true;
        }
      }
      if (typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)) {
        segment.usage.modelDurationMs += data.durationMs;
      }
      continue;
    }

    if (type === 'background.exit') {
      const bgFailed = data.status === 'failed' ||
        data.status === 'error' ||
        (data.status === 'exited' && data.exitCode !== null && data.exitCode !== undefined && data.exitCode !== 0) ||
        (data.signal != null && data.status !== 'stopped');
      if (bgFailed) {
        tracking.hasFailedBackgroundJob = true;
      }
      const bgEntry = {
        seq: eventSeq,
        jobId: data.jobId || null,
        originCallId: data.originCallId || null,
        status: data.status || null,
        exitCode: data.exitCode ?? null,
        signal: data.signal ?? null,
      };
      tracking.backgroundExits.push(bgEntry);
      const matchedLaunch = tracking.backgroundLaunches.find(l => {
        if (l.resolved) return false;
        if (l.jobId && bgEntry.jobId && l.jobId !== bgEntry.jobId) return false;
        if (l.jobId && bgEntry.jobId && l.jobId === bgEntry.jobId) {
          return !l.callId || !bgEntry.originCallId || l.callId === bgEntry.originCallId;
        }
        return Boolean(l.callId && bgEntry.originCallId && l.callId === bgEntry.originCallId);
      });
      if (matchedLaunch) {
        matchedLaunch.resolved = true;
        if (bgEntry.status === 'exited' && bgEntry.exitCode === 0) {
          segment.stats.shellSuccesses++;
        } else if (bgFailed) {
          segment.stats.shellFailures++;
        }
      }
      segment.backgroundEvents.push({
        ts: ts || null,
        jobId: data.jobId || null,
        pid: data.pid ?? null,
        command: data.command || '',
        status: data.status || null,
        exitCode: data.exitCode ?? null,
        signal: data.signal ?? null,
        durationMs: data.durationMs ?? null,
        managed: Boolean(data.managed),
        outputTail: data.outputTail ?? null,
        ...(data.originCallId ? { originCallId: data.originCallId } : {}),
        ...(data.originTurnId != null ? { originTurnId: data.originTurnId } : {}),
        ...(data.originRound != null ? { originRound: data.originRound } : {}),
      });
      continue;
    }

    if (type === 'plan.updated') {
      if (Array.isArray(data.steps)) {
        segment.plan = data.steps;
      }
      continue;
    }

    if (type === 'session.reset' || type === 'session.resumed') {
      flushPendingRoundTools();
      segment.endedAt = ts || segment.endedAt;
      finalizeSegment();
      startSegment();
      segment.startedAt = ts || null;
      if (type === 'session.resumed') {
        segment.resumedFrom = data.resumedFrom || null;
        if (data.resumedFrom?.pausedContentOmitted || data.pausedContentOmitted || data.hadPausedMessages) {
          tracking.hadAuditPause = true;
        }
        if (Array.isArray(data.restoredContents) && data.restoredContents.length) {
          const restoredMsgs = convertGeminiContentsToTrainingMessages(data.restoredContents, 'resumed', { markAsRestored: true });
          recordConvertedTruncationStats(restoredMsgs);
          segment.messages.push(...restoredMsgs);
        } else if (data.resumedFrom && ((data.resumedFrom.turnsRestored ?? 1) > 0 || data.resumedFrom.hadSummary) && (!Array.isArray(data.restoredContents) || !data.restoredContents.length)) {
          tracking.missingResumedContext = true;
        }
      } else {
        segment.resumedFrom = null;
      }
      continue;
    }

    if (type === 'session.setting') {
      if (data.key === 'effort') {
        sessionMeta.effort = data.value;
        segment.effort = data.value;
      }
      continue;
    }

    if (type === 'context.pruned') {
      flushPendingRoundTools();
      segment.stats.prunings++;
      segment.prunings.push({
        ts: ts || null,
        mode: data.mode || null,
        prunedCount: data.prunedCount ?? 0,
        bytesSaved: data.bytesSaved ?? 0,
        tokensAfter: data.tokensAfter ?? null,
      });
      if (exactContext && Array.isArray(data.prunedItems) && data.prunedItems.length) {
        applyPrunedItemsToMessages(segment.messages, data.prunedItems);
      }
      continue;
    }

    if (type === 'context.compressed') {
      flushPendingRoundTools();
      const pausedOmitted = Boolean(data.pausedContentOmitted || data.hadPausedMessages);
      if (pausedOmitted) {
        tracking.hadAuditPause = true;
      }
      segment.compressions.push({
        ts: ts || null,
        mode: data.mode || null,
        tokensBefore: data.tokensBefore ?? null,
        tokensAfter: data.tokensAfter ?? null,
        summary: pausedOmitted ? null : (data.summary || null),
        keptCount: data.keptCount ?? null,
        ...(pausedOmitted ? { pausedContentOmitted: true } : {}),
      });
      const keptMsgs = Array.isArray(data.keptMessages) && data.keptMessages.length
        ? convertGeminiContentsToTrainingMessages(data.keptMessages, 'kept', { markAsRestored: false })
        : null;
      if (keptMsgs) recordConvertedTruncationStats(keptMsgs);
      if (exactContext && (pausedOmitted || (typeof data.summary === 'string' && data.summary.trim()))) {
        const prevNonSys = segment.messages[0]?.role === 'system' ? segment.messages.slice(1) : segment.messages;
        if (keptMsgs) {
          const offset = prevNonSys.length - keptMsgs.length;
          for (let k = 0; k < keptMsgs.length; k++) {
            const prevMatch = offset + k >= 0 && offset + k < prevNonSys.length ? prevNonSys[offset + k] : null;
            if (prevMatch && prevMatch.role === keptMsgs[k].role) {
              if (prevMatch._fromRestoredContext) {
                Object.defineProperty(keptMsgs[k], '_fromRestoredContext', { value: true, enumerable: false, configurable: true });
              }
              if (typeof prevMatch._eventSeq === 'number') {
                stampEventSeq(keptMsgs[k], prevMatch._eventSeq);
              }
            } else if (segment.stats.turns === 0) {
              Object.defineProperty(keptMsgs[k], '_fromRestoredContext', { value: true, enumerable: false, configurable: true });
            }
          }
        }
        const nextMsgs = [];
        if (sessionMeta.systemInstruction) {
          nextMsgs.push({ role: 'system', content: sessionMeta.systemInstruction });
        }
        if (!pausedOmitted) {
          nextMsgs.push({ role: 'user', content: 'Recall the summary of our earlier conversation.' });
          nextMsgs.push({ role: 'assistant', content: data.summary.trim() });
        }
        if (keptMsgs) {
          nextMsgs.push(...keptMsgs);
        } else if (data.mode === 'inline' && activeTurnStartMsgIdx >= 0 && activeTurnStartMsgIdx < segment.messages.length) {
          // Backwards-compatible preservation of active turn messages for older logs lacking keptMessages.
          nextMsgs.push(...segment.messages.slice(activeTurnStartMsgIdx));
        }
        let retainedMinSeq = Infinity;
        for (const m of nextMsgs) {
          if (m && !m._fromRestoredContext && typeof m._eventSeq === 'number') {
            if (m._eventSeq < retainedMinSeq) retainedMinSeq = m._eventSeq;
          }
        }
        tracking.exactRetainedMinSeq = Math.max(
          tracking.exactRetainedMinSeq,
          Number.isFinite(retainedMinSeq) ? retainedMinSeq : eventSeq,
        );
        segment.messages = nextMsgs;
        if (activeTurnStartMsgIdx >= 0 && activeTurnUserText !== null) {
          let foundIdx = -1;
          for (let k = segment.messages.length - 1; k >= 0; k--) {
            if (segment.messages[k].role === 'user' && segment.messages[k].content === activeTurnUserText) {
              foundIdx = k;
              break;
            }
          }
          activeTurnStartMsgIdx = foundIdx;
          lastCompletedToolRoundMsgLen = recomputeLastCompletedToolRoundMsgLen(segment.messages, activeTurnStartMsgIdx);
          // Do NOT overwrite lastCompletedToolRoundCheckpoint here: if the active turn later rolls back,
          // live agent.mjs reverts to the pre-compaction lastCompletedToolRoundContext (or pre-turn context).
        } else {
          activeTurnStartMsgIdx = -1;
          lastCompletedToolRoundMsgLen = -1;
        }
      }
      continue;
    }

    if (type === 'turn.start') {
      flushPendingRoundTools();
      if (exactContext) {
        preTurnCheckpoint = cloneReplayMessages(segment.messages);
        preTurnExactRetainedMinSeq = tracking.exactRetainedMinSeq;
        lastCompletedToolRoundCheckpoint = null;
      }
      if (event.turnId !== undefined && !segment.turnIds.includes(event.turnId)) {
        segment.turnIds.push(event.turnId);
      }
      segment.stats.turns++;
      if (!segment.startedAt) segment.startedAt = ts || null;
      const parts = Array.isArray(data.parts) ? data.parts : [];
      if (data.hasMultimodalInput || parts.some(p => p?.inlineData)) {
        tracking.hasMultimodalInput = true;
      }
      activeTurnId = event.turnId ?? null;
      activeTurnStartMsgIdx = segment.messages.length;
      activeTurnUserText = userPartsToText(parts);
      lastCompletedToolRoundMsgLen = -1;
      segment.messages.push(stampEventSeq({
        role: 'user',
        content: activeTurnUserText,
        ...(data.inputSource ? { inputSource: data.inputSource } : {}),
        ...(data.hasMultimodalInput || parts.some(p => p?.inlineData) ? { hasMultimodalInput: true } : {}),
      }, eventSeq));
      continue;
    }

    if (type === 'turn.steer') {
      flushPendingRoundTools();
      if (data.pausedContentOmitted || (Number(data.pausedNotesOmitted) || 0) > 0) {
        tracking.hadAuditPause = true;
      }
      const notes = Array.isArray(data.notes) ? data.notes.map(String).filter(Boolean) : [];
      if (notes.length) {
        const atCompletedToolRoundEnd = lastCompletedToolRoundMsgLen > 0 && lastCompletedToolRoundMsgLen === segment.messages.length;
        segment.stats.steers += notes.length;
        segment.messages.push(stampEventSeq({
          role: 'user',
          content: notes.map(n => `[Mid-turn user steering]: ${n}`).join('\n'),
          steered: true,
        }, eventSeq));
        if (atCompletedToolRoundEnd) {
          lastCompletedToolRoundMsgLen = segment.messages.length;
          if (exactContext) {
            lastCompletedToolRoundCheckpoint = cloneReplayMessages(segment.messages);
          }
        }
      }
      continue;
    }

    if (type === 'turn.undo') {
      flushPendingRoundTools();
      segment.stats.undos++;
      const files = Array.isArray(data.files) ? data.files : [];
      if (files.length > 0) {
        tracking.lastEditSeq = eventSeq;
        const undoEditTurnId = event.turnId ?? activeTurnId;
        tracking.lastEditTurnId = (typeof undoEditTurnId === 'number' && Number.isFinite(undoEditTurnId)) ? undoEditTurnId : null;
        tracking.lastVerificationPassed = false;
      }
      segment.undos.push({
        ts: ts || null,
        undoneTurnId: data.undoneTurnId ?? event.turnId ?? null,
        files,
      });
      if (exactContext && (data.contextNote || files.length)) {
        const list = files.map(f => `${f.action} ${f.path}`).join(', ');
        const userNote = data.contextNote?.user || `[User ran /undo to revert turn #${data.undoneTurnId ?? event.turnId ?? '?'}: ${list}]`;
        const assistantNote = data.contextNote?.assistant || `Understood — turn #${data.undoneTurnId ?? event.turnId ?? '?'} file changes were reverted (${list}).`;
        segment.messages.push({ role: 'user', content: userNote });
        segment.messages.push({ role: 'assistant', content: assistantNote });
      }
      continue;
    }

    if (type === 'model.retry') {
      segment.stats.retries++;
      continue;
    }

    if (type === 'model.error') {
      segment.stats.modelErrors++;
      continue;
    }

    if (type === 'model.response') {
      flushPendingRoundTools();
      segment.stats.modelCalls++;
      if (data.truncated || (Array.isArray(data.toolCalls) && data.toolCalls.some(c => c?.rawTruncated))) {
        segment.stats.truncatedResponses++;
      }
      const u = data.usage && typeof data.usage === 'object' ? data.usage : null;
      if (u) {
        segment.usage.inputTokens += Number(u.promptTokenCount ?? u.inputTokens ?? 0) || 0;
        segment.usage.outputTokens += Number(u.candidatesTokenCount ?? u.outputTokens ?? 0) || 0;
        segment.usage.thoughtTokens += Number(u.thoughtsTokenCount ?? u.thoughtTokens ?? 0) || 0;
        segment.usage.cachedTokens += Number(u.cachedContentTokenCount ?? u.cachedTokens ?? 0) || 0;
        if (typeof u.costUsd === 'number' && Number.isFinite(u.costUsd)) {
          segment.usage.costUsd += u.costUsd;
          tracking.hasKnownCost = true;
        }
      }
      if (typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)) {
        segment.usage.modelDurationMs += data.durationMs;
      }
      const turnId = event.turnId ?? activeTurnId ?? 0;
      const round = event.round ?? 0;
      const msg = {
        role: 'assistant',
        content: typeof data.text === 'string' ? data.text : '',
      };
      if (typeof data.thoughts === 'string' && data.thoughts) {
        msg.reasoning = data.thoughts;
      }
      if (Array.isArray(data.reasoningDetails) && hasDistinctReasoningDetails(data.reasoningDetails, msg.reasoning)) {
        msg.reasoningDetails = data.reasoningDetails;
      }
      const hasCalls = Array.isArray(data.toolCalls) && data.toolCalls.length > 0;
      if (Array.isArray(data.parts) && hasNonTrivialPartStructure(data.parts)) {
        msg.parts = compactPartsForTrajectory(data.parts, hasCalls);
      }
      if (data.finishReason) {
        msg.finishReason = data.finishReason;
      }
      if (data.truncated) {
        msg.truncated = true;
      }
      if (typeof data.durationMs === 'number') msg.durationMs = data.durationMs;
      if (u && Object.keys(u).length) msg.usage = u;
      if (hasCalls) {
        expectedRoundKey = `${turnId}:${round}`;
        expectedRoundCallCount = data.toolCalls.length;
        expectedRoundCallIds = new Map();
        expectedRoundCallNames = new Map();
        expectedRoundHadDuplicateIds = false;
        roundHadStructuralError = false;
        msg.tool_calls = data.toolCalls.map((call, idx) => {
          const id = call.id || `call_${turnId}_${round}_${idx}`;
          callIdMap.set(`${turnId}:${round}:${idx}`, id);
          declaredCallIds.add(id);
          const prevCount = expectedRoundCallIds.get(id) || 0;
          if (prevCount > 0) {
            expectedRoundHadDuplicateIds = true;
            if (tracking) tracking.duplicateToolCalls++;
          }
          expectedRoundCallIds.set(id, prevCount + 1);
          const callName = typeof call.name === 'string' ? call.name.trim() : '';
          if (!callName) {
            roundHadStructuralError = true;
            if (tracking) tracking.missingToolCallNames++;
          } else {
            expectedRoundCallNames.set(id, callName);
          }
          const rawArgStr = call.rawArgs !== undefined ? String(call.rawArgs) : JSON.stringify(call.args ?? {});
          if (call.invalidArgsError || !hasValidToolCallJsonArgs(rawArgStr)) {
            roundHadStructuralError = true;
            if (tracking) tracking.invalidToolCallArgs++;
          }
          return {
            id,
            type: 'function',
            function: {
              name: call.name,
              arguments: rawArgStr,
            },
            ...(call.invalidArgsError ? { invalidArgsError: call.invalidArgsError } : {}),
            ...(call.rawTruncated ? { rawTruncated: true } : {}),
          };
        });
      } else {
        expectedRoundKey = null;
        expectedRoundCallCount = 0;
        expectedRoundCallIds = null;
        expectedRoundCallNames = null;
        expectedRoundHadDuplicateIds = false;
        roundHadStructuralError = false;
      }
      segment.messages.push(stampEventSeq(msg, eventSeq));
      continue;
    }

    if (type === 'tool.loop_guard') {
      const key = `${event.turnId ?? activeTurnId ?? 0}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      segment.stats.loopGuards++;
      const toolMsg = toolMessageByKey.get(key);
      if (toolMsg && typeof data.loopGuard === 'string') {
        try {
          const parsed = JSON.parse(toolMsg.content);
          if (parsed && typeof parsed === 'object') {
            parsed.loopGuard = data.loopGuard;
            toolMsg.content = JSON.stringify(parsed);
          }
        } catch {}
      }
      continue;
    }

    if (type === 'tool.result') {
      if (data.pausedContentOmitted) tracking.hadAuditPause = true;
      segment.stats.toolCalls++;
      const turnId = event.turnId ?? activeTurnId ?? 0;
      const round = event.round ?? 0;
      const callIndex = event.callIndex ?? 0;
      const roundKey = `${turnId}:${round}`;
      // Do NOT prematurely flush/checkpoint the currently open round on a mismatched roundKey;
      // treat out-of-round results as structural defects on the active round (matching findCommittedSummary).
      if (pendingRoundKey === null) {
        pendingRoundKey = expectedRoundKey || roundKey;
      }
      const key = `${turnId}:${round}:${callIndex}`;
      const callId = data.callId || callIdMap.get(key) || `call_${turnId}_${round}_${callIndex}`;
      const roundMatchesExpected = expectedRoundKey !== null && roundKey === expectedRoundKey;
      const idMatchesExpected = Boolean(expectedRoundCallIds && expectedRoundCallIds.has(callId));
      const expectedNameForId = expectedRoundCallNames?.get(callId) || null;
      const nameMatchesExpected = !expectedNameForId || data.tool === expectedNameForId;
      if (!roundMatchesExpected || !idMatchesExpected || !nameMatchesExpected) {
        tracking.orphanedToolResults++;
        roundHadStructuralError = true;
      }
      if (data.hasMultimodalObservation || data.media === true) {
        tracking.hasMultimodalObservation = true;
      }
      if (data.auditContentTruncated || data.result?.auditContentTruncated || data.result?.auditTruncated || data.modelResult?.auditContentTruncated || data.modelResult?.auditTruncated) {
        tracking.hasTruncatedAuditObservation = true;
      }
      if (data.invalidArgsError) {
        tracking.invalidToolCallArgs++;
      }
      if (data.status === 'declined') {
        segment.stats.declinedToolCalls++;
      }
      if (data.tool === 'shell') {
        if (data.stdoutTruncated || data.stderrTruncated) {
          tracking.hasTruncatedShellOutput = true;
        }
        if (data.snapshotStatus && data.snapshotStatus !== 'ok' && data.snapshotStatus !== 'skipped') {
          tracking.hasMissingOrTruncatedDiff = true;
        }
        if (data.status !== 'skipped') {
          segment.stats.shellCalls++;
          if (data.background === true) {
            segment.stats.backgroundShellCalls++;
            if (data.status === 'declined') segment.stats.declinedShellCalls++;
            else if (data.status === 'ok') {
              tracking.backgroundLaunches.push({
                seq: eventSeq,
                callId: data.callId || null,
                jobId: data.jobId || null,
              });
            } else {
              segment.stats.shellFailures++;
            }
          } else if (data.status === 'declined') {
            segment.stats.declinedShellCalls++;
          } else if (data.status === 'ok' && data.exitCode === 0) {
            segment.stats.shellSuccesses++;
          } else {
            segment.stats.shellFailures++;
          }
          if (data.background !== true && Array.isArray(data.backgroundJobs) && data.backgroundJobs.length > 0) {
            for (const bj of data.backgroundJobs) {
              if (!bj || typeof bj !== 'object') continue;
              tracking.backgroundLaunches.push({
                seq: eventSeq,
                callId: data.callId || null,
                jobId: bj.jobId || bj.id || null,
              });
            }
          }
          if (data.background !== true && data.status !== 'declined' && typeof data.command === 'string') {
            const vClass = classifyVerificationCommand(data.command);
            if (data.status === 'ok' && data.exitCode === 0) {
              if (vClass.isStrictVerifier) {
                tracking.lastVerificationSeq = eventSeq;
                tracking.lastVerificationPassed = true;
                tracking.lastVerificationCommand = data.command;
              }
            } else if (vClass.isStrictVerifier || vClass.hasAnyVerifier) {
              tracking.lastVerificationSeq = eventSeq;
              tracking.lastVerificationPassed = false;
              tracking.lastVerificationCommand = data.command;
            }
          }
        }
      } else if (editToolNames.has(data.tool)) {
        if (data.status !== 'skipped') {
          segment.stats.editCalls++;
          const editChange = data.change ?? data.result?.change ?? null;
          const isNoOpEdit = editChange === 'unchanged' || data.changed === false || data.result?.changed === false;
          if (data.status === 'ok' && isNoOpEdit) {
            segment.stats.editNoOps++;
            tracking.editNoOps++;
          } else if (data.status === 'ok') {
            tracking.editAttempts++;
            segment.stats.editSuccesses++;
            tracking.editSuccesses++;
            tracking.effectiveEditSuccesses++;
            tracking.lastEditSeq = eventSeq;
            const editTurnId = event.turnId ?? activeTurnId;
            tracking.lastEditTurnId = (typeof editTurnId === 'number' && Number.isFinite(editTurnId)) ? editTurnId : null;
          } else {
            tracking.editAttempts++;
            segment.stats.editFailures++;
          }
        }
      }
      const toolMsg = stampEventSeq({
        role: 'tool',
        tool_call_id: callId,
        name: data.tool || 'unknown',
        content: JSON.stringify(toTrainingToolResult(data)),
      }, eventSeq);
      if (data.media === true || data.hasMultimodalObservation) {
        Object.defineProperty(toolMsg, '_hasMediaObservation', { value: true, enumerable: false, configurable: true, writable: true });
      }
      if (data.status === 'cancelled') {
        Object.defineProperty(toolMsg, '_status', { value: 'cancelled', enumerable: false, configurable: true });
      }
      toolMessageByKey.set(key, toolMsg);
      pendingRoundTools.push({ callIndex, seq: eventSeq, status: data.status || null, msg: toolMsg });
      continue;
    }

    if (type === 'tool.responses') {
      if (data.pausedContentOmitted) tracking.hadAuditPause = true;
      const parts = Array.isArray(data.parts) ? data.parts : [];
      const turnId = event.turnId ?? activeTurnId ?? 0;
      const round = event.round ?? 0;
      const existingIds = new Set(pendingRoundTools.map(item => item.msg?.tool_call_id).filter(Boolean));
      let fallbackIdx = 0;
      for (const part of parts) {
        const fr = part?.functionResponse;
        if (!fr) continue;
        const callIndex = fallbackIdx++;
        const key = `${turnId}:${round}:${callIndex}`;
        const callId = fr.id || callIdMap.get(key) || `call_${turnId}_${round}_${callIndex}`;
        if (existingIds.has(callId)) continue;
        existingIds.add(callId);
        if (fr.response?.auditContentTruncated || fr.response?.auditTruncated) {
          tracking.hasTruncatedAuditObservation = true;
        }
        if (pendingRoundKey === null) {
          pendingRoundKey = expectedRoundKey || `${turnId}:${round}`;
        }
        const toolMsg = stampEventSeq({
          role: 'tool',
          tool_call_id: callId,
          name: fr.name || 'unknown',
          content: JSON.stringify(fr.response ?? {}),
        }, eventSeq);
        toolMessageByKey.set(key, toolMsg);
        pendingRoundTools.push({ callIndex, seq: eventSeq, status: fr.response?.error ? 'error' : 'ok', msg: toolMsg });
      }
      continue;
    }

    if (type === 'turn.end') {
      const status = data.status || 'completed';
      flushPendingRoundTools({ allowMissingOnRollback: status === 'cancelled' || status === 'error' });
      segment.endedAt = ts || segment.endedAt;
      if (data.hasMultimodalInput) tracking.hasMultimodalInput = true;
      if (data.hasMultimodalObservation) tracking.hasMultimodalObservation = true;
      if (data.status === 'completed') {
        segment.stats.completedTurns++;
      } else if (data.status === 'max_rounds') {
        segment.stats.maxRoundsTurns++;
      } else if (data.status === 'cancelled' || data.status === 'error') {
        if (data.status === 'cancelled') segment.stats.cancelledTurns++;
        else segment.stats.failedTurns++;
        if (exactContext) {
          if (data.preservedProgress && (lastCompletedToolRoundCheckpoint || (activeTurnStartMsgIdx >= 0 && lastCompletedToolRoundMsgLen > activeTurnStartMsgIdx))) {
            if (lastCompletedToolRoundCheckpoint) {
              segment.messages = cloneReplayMessages(lastCompletedToolRoundCheckpoint);
            } else {
              segment.messages = segment.messages.slice(0, lastCompletedToolRoundMsgLen);
            }
            const note = data.rollbackNote ||
              (data.status === 'cancelled'
                ? '[Previous turn was cancelled after completing the tool steps above.]'
                : `[Previous turn stopped after an error (${data.error || 'error'}) following the tool steps above.]`);
            segment.messages.push({ role: 'assistant', content: note });
          } else if (data.preservedProgress && activeTurnUserText && (data.rollbackNote || Number(data.filesChanged) > 0)) {
            if (preTurnCheckpoint !== null) {
              segment.messages = cloneReplayMessages(preTurnCheckpoint);
              tracking.exactRetainedMinSeq = preTurnExactRetainedMinSeq;
            } else if (activeTurnStartMsgIdx >= 0) {
              segment.messages = segment.messages.slice(0, activeTurnStartMsgIdx);
            }
            const note = data.rollbackNote ||
              (data.status === 'cancelled'
                ? '[Previous turn was cancelled after modifying files on disk.]'
                : '[Previous turn stopped after modifying files on disk.]');
            segment.messages.push({ role: 'user', content: activeTurnUserText });
            segment.messages.push({ role: 'assistant', content: note });
          } else if (preTurnCheckpoint !== null) {
            segment.messages = cloneReplayMessages(preTurnCheckpoint);
            tracking.exactRetainedMinSeq = preTurnExactRetainedMinSeq;
          } else if (activeTurnStartMsgIdx >= 0) {
            segment.messages = segment.messages.slice(0, activeTurnStartMsgIdx);
          }
        }
      }
      activeTurnId = null;
      activeTurnStartMsgIdx = -1;
      activeTurnUserText = null;
      lastCompletedToolRoundMsgLen = -1;
      preTurnCheckpoint = null;
      preTurnExactRetainedMinSeq = -1;
      lastCompletedToolRoundCheckpoint = null;
      continue;
    }

    if (type === 'review.request') {
      tracking.pendingReviewRequests.push({ reviewId: data.reviewId ?? null, seq: eventSeq });
      continue;
    }

    if (type === 'review.error' || type === 'review.cancelled') {
      if (data.reviewId != null) {
        const targetId = String(data.reviewId);
        const idx = tracking.pendingReviewRequests.findIndex(r => r.reviewId != null && String(r.reviewId) === targetId);
        if (idx >= 0) tracking.pendingReviewRequests.splice(idx, 1);
      } else if (tracking.pendingReviewRequests.length) {
        tracking.pendingReviewRequests.shift();
      }
      continue;
    }

    if (type === 'review.result') {
      let startedSeq = eventSeq;
      if (data.reviewId != null) {
        const targetId = String(data.reviewId);
        const idx = tracking.pendingReviewRequests.findIndex(r => r.reviewId != null && String(r.reviewId) === targetId);
        if (idx >= 0) {
          startedSeq = tracking.pendingReviewRequests[idx].seq;
          tracking.pendingReviewRequests.splice(idx, 1);
        } else if (tracking.pendingReviewRequests.length) {
          // Conservative fallback: never let an unmatched review.result jump ahead of an outstanding earlier request.
          startedSeq = Math.min(...tracking.pendingReviewRequests.map(r => r.seq));
        }
      } else if (tracking.pendingReviewRequests.length) {
        startedSeq = tracking.pendingReviewRequests.shift().seq;
      }
      const hasExplicitCoverage = (Array.isArray(data.turnIds) && data.turnIds.length > 0) ||
        (data.turnIds !== undefined && data.turnIds !== null && !Array.isArray(data.turnIds)) ||
        (data.reviewedTurnId !== undefined && data.reviewedTurnId !== null);
      let rTurns = [];
      if (Array.isArray(data.turnIds)) {
        rTurns = data.turnIds.filter(n => typeof n === 'number' && Number.isFinite(n));
      }
      if (!rTurns.length && typeof data.reviewedTurnId === 'number' && Number.isFinite(data.reviewedTurnId)) {
        rTurns = [data.reviewedTurnId];
      }
      if (data.verdict === 'lgtm') {
        tracking.lastLgtmSeq = eventSeq;
        tracking.lastLgtmEffectiveSeq = startedSeq;
        tracking.lastLgtmHasExplicitCoverage = hasExplicitCoverage;
        tracking.lastLgtmTurnIds = new Set(rTurns);
      }
      segment.reviews.push({
        reviewId: data.reviewId ?? null,
        ts: ts || null,
        turnIds: rTurns,
        backend: data.backend || null,
        model: data.model || null,
        trigger: data.trigger || null,
        verdict: data.verdict || null,
        text: data.text || '',
        threadId: data.threadId || null,
        durationMs: data.durationMs ?? null,
      });
      continue;
    }

    if (type === 'turn.annotation') {
      segment.annotations.push({
        turnId: event.turnId ?? data.turnId ?? null,
        label: data.label || null,
        note: data.note || null,
        ts: ts || null,
      });
      continue;
    }

    if (type === 'session.end') {
      flushPendingRoundTools();
      segment.endedAt = ts || segment.endedAt;
    }
  }

  finalizeSegment();
  return trajectories;
}

export function buildTrajectories(events, options = {}) {
  const normalizedContextMode = normalizeContextMode(options?.contextMode, 'contextMode');
  const buckets = partitionEventsBySession(events);
  const all = [];
  for (const bucket of buckets) {
    all.push(...buildTrajectoriesForSession(bucket.events, { ...options, contextMode: normalizedContextMode }));
  }
  return all;
}

function isVisibleForRound(entryRound, stepRound, stepHasRound) {
  if (!stepHasRound || entryRound === null || entryRound === undefined) return true;
  return entryRound < stepRound;
}

function buildShellStepsForSession(events) {
  const steps = [];
  let sessionId = null;
  let appVersion = null;
  let sanitizationVersion = null;
  let environment = null;
  let model = null;
  const turns = new Map();
  const callsByKey = new Map();
  const approvals = new Map();
  const roundReasoning = new Map();
  const roundRequestIdx = new Map();
  const stepsByKey = new Map();
  const pendingFileChanges = new Map();
  const pendingAnnotations = [];
  let activeTurnId = null;
  let activeTurnKey = null;
  let turnInstanceSeq = 0;
  let prevNumericSeq = null;
  let sessionHasSequenceGap = false;
  let sessionHasMultimodal = false;

  for (let evIdx = 0; evIdx < events.length; evIdx++) {
    const event = events[evIdx];
    if (!event || typeof event !== 'object') continue;
    const { type, data = {}, ts } = event;

    if (type === 'session.start') {
      if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
        prevNumericSeq = event.seq;
      }
    } else if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
      if (prevNumericSeq === null) {
        if (event.seq > 1) sessionHasSequenceGap = true;
      } else if (event.seq !== prevNumericSeq + 1) {
        sessionHasSequenceGap = true;
      }
      prevNumericSeq = event.seq;
    } else if (prevNumericSeq !== null) {
      sessionHasSequenceGap = true;
    }
    if (eventContainsMultimodalMedia(event)) {
      sessionHasMultimodal = true;
    }

    if (type === 'session.start') {
      sessionId = event.sessionId || sessionId;
      appVersion = data.appVersion || appVersion;
      sanitizationVersion = data.sanitizationVersion ?? sanitizationVersion;
      environment = data.environment || environment;
      model = data.model || model;
      activeTurnId = null;
      activeTurnKey = null;
      continue;
    }

    if (type === 'turn.start') {
      turnInstanceSeq += 1;
      const turnId = event.turnId ?? 0;
      const turnKey = event.turnId != null ? `id:${event.turnId}` : `anon:${turnInstanceSeq}`;
      activeTurnId = turnId;
      activeTurnKey = turnKey;
      turns.set(turnKey, {
        turnId,
        status: 'incomplete',
        userGoal: userPartsToText(data.parts),
        steers: [],
        clarifications: [],
        priorCommands: [],
        steps: [],
      });
      continue;
    }

    if (type === 'turn.end') {
      const endKey = event.turnId != null ? `id:${event.turnId}` : activeTurnKey;
      const endingTurn = endKey ? turns.get(endKey) : null;
      if (endingTurn) {
        endingTurn.status = data.status || 'completed';
      }
      activeTurnId = null;
      activeTurnKey = null;
      continue;
    }

    const resolvedTurnKey = event.turnId != null ? `id:${event.turnId}` : (activeTurnKey ?? 'id:0');

    if (type === 'turn.steer') {
      const turn = turns.get(resolvedTurnKey);
      const notes = Array.isArray(data.notes) ? data.notes.map(String).filter(Boolean) : [];
      const steerRound = typeof event.round === 'number' && Number.isFinite(event.round) ? event.round : null;
      if (turn && notes.length) {
        for (const note of notes) turn.steers.push({ text: note, round: steerRound });
      }
      continue;
    }

    if (type === 'tool.result' && data.tool === 'ask_user' && data.status === 'ok') {
      const turn = turns.get(resolvedTurnKey);
      const askRound = typeof event.round === 'number' && Number.isFinite(event.round) ? event.round : null;
      if (turn && data.result?.answer) {
        turn.clarifications.push({
          question: data.question || data.result?.question || '',
          answer: String(data.result.answer),
          source: data.source || data.result?.source || 'user',
          round: askRound,
        });
      }
      continue;
    }

    if (type === 'model.request') {
      const round = event.round ?? 0;
      const rKey = `${resolvedTurnKey}:${round}`;
      if (!roundRequestIdx.has(rKey)) roundRequestIdx.set(rKey, evIdx);
      continue;
    }

    if (type === 'model.response') {
      const round = event.round ?? 0;
      const reqIdx = roundRequestIdx.get(`${resolvedTurnKey}:${round}`) ?? evIdx;
      roundReasoning.set(`${resolvedTurnKey}:${round}`, {
        thoughts: typeof data.thoughts === 'string' ? data.thoughts : '',
        text: typeof data.text === 'string' ? data.text : '',
      });
      if (Array.isArray(data.toolCalls)) {
        data.toolCalls.forEach((call, idx) => {
          if (call?.name === 'shell') {
            const key = `${resolvedTurnKey}:${round}:${idx}`;
            if (!callsByKey.has(key)) callsByKey.set(key, { args: call.args ?? {}, decisionIdx: reqIdx });
          }
        });
      }
      continue;
    }

    if (type === 'tool.call' && data.tool === 'shell') {
      const round = event.round ?? 0;
      const key = `${resolvedTurnKey}:${round}:${event.callIndex ?? 0}`;
      const existing = callsByKey.get(key);
      const reqIdx = roundRequestIdx.get(`${resolvedTurnKey}:${round}`) ?? evIdx;
      callsByKey.set(key, { args: data.args ?? {}, decisionIdx: existing?.decisionIdx ?? reqIdx });
      continue;
    }

    if (type === 'tool.approval' && data.tool === 'shell') {
      const key = `${resolvedTurnKey}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      approvals.set(key, {
        decision: data.decision || null,
        revealed: Boolean(data.revealed),
        durationMs: data.durationMs ?? null,
      });
      continue;
    }

    if (type === 'file.changes' && (!data.tool || data.tool === 'shell')) {
      const key = `${resolvedTurnKey}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      const changeSummary = {
        mode: data.mode || null,
        git: data.git || null,
        summary: data.summary || null,
        files: Array.isArray(data.files) ? data.files : [],
        totalDiffBytes: data.totalDiffBytes ?? 0,
        diffTruncated: Boolean(data.diffTruncated),
      };
      const existingStep = stepsByKey.get(key);
      if (existingStep) existingStep.fileChanges = changeSummary;
      else pendingFileChanges.set(key, changeSummary);
      continue;
    }

    if (type === 'tool.result' && data.tool === 'shell') {
      const turnId = event.turnId ?? activeTurnId ?? 0;
      const hasRound = typeof event.round === 'number' && Number.isFinite(event.round);
      const round = hasRound ? event.round : 0;
      const callIndex = event.callIndex ?? 0;
      const stepKey = `${resolvedTurnKey}:${round}:${callIndex}`;
      let turn = turns.get(resolvedTurnKey);
      if (!turn) {
        turn = { turnId, status: 'incomplete', userGoal: '', steers: [], clarifications: [], priorCommands: [], steps: [] };
        turns.set(resolvedTurnKey, turn);
      }
      const reason = roundReasoning.get(`${resolvedTurnKey}:${round}`) || { thoughts: '', text: '' };
      const callInfo = callsByKey.get(stepKey) || null;
      const approval = approvals.get(stepKey) || null;
      const visibleSteers = turn.steers
        .filter(s => isVisibleForRound(s.round, round, hasRound))
        .map(s => s.text);
      const visibleClarifications = turn.clarifications
        .filter(c => isVisibleForRound(c.round, round, hasRound))
        .map(({ question, answer, source }) => ({ question, answer, source: source || 'user' }));
      const decisionIdx = callInfo?.decisionIdx ?? evIdx;
      const visiblePriorCommands = turn.priorCommands
        .filter(item => isVisibleForRound(item.round, round, hasRound))
        .map(item => {
          if (item.background && (item.bgExitIdx === null || item.bgExitIdx === undefined || item.bgExitIdx > decisionIdx)) {
            return {
              command: item.command,
              exitCode: null,
              status: item.launchStatus === 'ok' ? 'running' : item.launchStatus,
            };
          }
          return { command: item.command, exitCode: item.exitCode, status: item.status };
        });
      const goalParts = [
        turn.userGoal,
        ...visibleSteers.map(s => `[Mid-turn user steering]: ${s}`),
        ...visibleClarifications.map(c => `[${c.source === 'autonomous' ? 'Autonomous plan answer' : 'User answer'} to "${c.question}"]: ${c.answer}`),
      ].filter(Boolean);
      const resolvedCommand = data.command ?? data.args?.command ?? callInfo?.args?.command ?? '';
      const resolvedCwd = data.cwd ?? data.args?.cwd ?? callInfo?.args?.cwd ?? environment?.workspace ?? null;
      const isBackground = Boolean(data.background === true);
      let bgExit = null;
      let bgExitIdx = null;
      if (isBackground) {
        for (let bgIdx = evIdx + 1; bgIdx < events.length; bgIdx++) {
          const bgEv = events[bgIdx];
          if (bgEv?.type !== 'background.exit' || !bgEv.data) continue;
          if (data.jobId && bgEv.data.jobId && bgEv.data.jobId !== data.jobId) continue;
          if (data.jobId && bgEv.data.jobId && bgEv.data.jobId === data.jobId) {
            if (!data.callId || !bgEv.data.originCallId || bgEv.data.originCallId === data.callId) {
              bgExit = bgEv.data;
              bgExitIdx = bgIdx;
              break;
            }
          }
          if (!data.jobId && data.callId && bgEv.data.originCallId && bgEv.data.originCallId === data.callId) {
            bgExit = bgEv.data;
            bgExitIdx = bgIdx;
            break;
          }
        }
      }
      const launchSucceeded = isBackground ? data.status === 'ok' : null;
      const executionStatus = isBackground
        ? (data.status !== 'ok'
            ? (data.status || 'error')
            : !bgExit
              ? 'running'
              : bgExit.status === 'exited' && bgExit.exitCode === 0
                ? 'completed'
                : bgExit.status === 'stopped'
                  ? 'stopped'
                  : bgExit.status === 'exited' && bgExit.exitCode == null
                    ? 'exited_unknown'
                    : 'failed')
        : (data.status || null);
      const effectiveExitCode = isBackground ? (bgExit?.exitCode ?? null) : (data.exitCode ?? null);
      let externalBackgroundUnverified = false;
      if (!isBackground && Array.isArray(data.backgroundJobs) && data.backgroundJobs.length > 0) {
        for (const bj of data.backgroundJobs) {
          if (!bj || typeof bj !== 'object') continue;
          const bjId = bj.jobId || bj.id || null;
          let matchedBg = null;
          for (let bgIdx = evIdx + 1; bgIdx < events.length; bgIdx++) {
            const bgEv = events[bgIdx];
            if (bgEv?.type !== 'background.exit' || !bgEv.data) continue;
            if (bjId && bgEv.data.jobId && bgEv.data.jobId !== bjId) continue;
            if (bjId && bgEv.data.jobId && bgEv.data.jobId === bjId) {
              if (!data.callId || !bgEv.data.originCallId || bgEv.data.originCallId === data.callId) {
                matchedBg = bgEv.data;
                break;
              }
            }
            if (!bjId && data.callId && bgEv.data.originCallId && bgEv.data.originCallId === data.callId) {
              matchedBg = bgEv.data;
              break;
            }
          }
          if (!matchedBg || matchedBg.status !== 'exited' || matchedBg.exitCode !== 0) {
            externalBackgroundUnverified = true;
            break;
          }
        }
      }
      const effectiveSucceeded = isBackground
        ? Boolean(data.status === 'ok' && bgExit && bgExit.status === 'exited' && bgExit.exitCode === 0)
        : Boolean(data.status === 'ok' && data.exitCode === 0 && !externalBackgroundUnverified);

      const step = {
        schema: shellStepSchemaVersion,
        sessionId: event.sessionId || sessionId,
        appVersion,
        sanitizationVersion,
        ts: ts || null,
        turnId,
        round,
        callIndex,
        ...(data.callId ? { callId: data.callId } : {}),
        model,
        environment,
        userGoal: goalParts.join('\n'),
        ...(visibleSteers.length ? { steers: visibleSteers } : {}),
        ...(visibleClarifications.length ? { clarifications: visibleClarifications } : {}),
        reasoning: reason.thoughts,
        assistantMessage: reason.text,
        priorCommands: visiblePriorCommands,
        command: resolvedCommand,
        cwd: resolvedCwd,
        background: isBackground,
        ...(data.jobId ? { jobId: data.jobId } : {}),
        ...(data.pid != null ? { pid: data.pid } : {}),
        ...(launchSucceeded !== null ? { launchSucceeded } : {}),
        executionStatus,
        ...(bgExit ? { backgroundExit: { status: bgExit.status ?? null, exitCode: bgExit.exitCode ?? null, signal: bgExit.signal ?? null, managed: bgExit.managed ?? null, durationMs: bgExit.durationMs ?? null } } : {}),
        approval: approval?.decision ?? null,
        approvalDurationMs: approval?.durationMs ?? null,
        status: data.status || null,
        exitCode: effectiveExitCode,
        signal: isBackground ? (bgExit?.signal ?? null) : (data.signal ?? null),
        timedOut: Boolean(data.timedOut),
        error: data.error ?? null,
        stdout: data.stdout ?? '',
        stderr: data.stderr ?? '',
        stdoutBytes: data.stdoutBytes ?? Buffer.byteLength(String(data.stdout ?? ''), 'utf8'),
        stderrBytes: data.stderrBytes ?? Buffer.byteLength(String(data.stderr ?? ''), 'utf8'),
        stdoutTruncated: Boolean(data.stdoutTruncated),
        stderrTruncated: Boolean(data.stderrTruncated),
        ...(data.snapshotStatus ? { snapshotStatus: data.snapshotStatus } : {}),
        ...(data.externalChangesBeforeCommand ? { externalChangesBeforeCommand: true } : {}),
        durationMs: isBackground ? (bgExit?.durationMs ?? data.durationMs ?? null) : (data.durationMs ?? null),
        succeeded: effectiveSucceeded,
        turnStatus: turn?.status ?? null,
        fileChanges: pendingFileChanges.get(stepKey) ?? null,
        annotations: [],
      };
      stepsByKey.set(stepKey, step);
      steps.push(step);
      if (Array.isArray(turn.steps)) turn.steps.push(step);
      if (data.status !== 'skipped') {
        turn.priorCommands.push({
          command: step.command,
          exitCode: step.exitCode,
          status: step.executionStatus || step.status,
          launchStatus: step.status,
          background: isBackground,
          bgExitIdx,
          round: hasRound ? round : null,
        });
      }
      continue;
    }

    if (type === 'turn.annotation') {
      pendingAnnotations.push({
        turnId: event.turnId ?? data.turnId ?? null,
        label: data.label || null,
        note: data.note || null,
        ts: ts || null,
      });
    }
  }

  for (const turn of turns.values()) {
    for (const step of turn.steps || []) {
      step.turnStatus = turn.status;
    }
  }
  if (sessionHasSequenceGap || sessionHasMultimodal) {
    for (const step of steps) {
      if (sessionHasSequenceGap) step.sessionHasSequenceGap = true;
      if (sessionHasMultimodal) step.sessionHasMultimodal = true;
    }
  }
  for (const annotation of pendingAnnotations) {
    for (const step of steps) {
      if (annotation.turnId === null || step.turnId === annotation.turnId) {
        step.annotations.push(annotation);
      }
    }
  }

  return steps;
}

export function buildShellSteps(events) {
  const buckets = partitionEventsBySession(events);
  const all = [];
  for (const bucket of buckets) {
    all.push(...buildShellStepsForSession(bucket.events));
  }
  return all;
}

function buildEditStepsForSession(events) {
  const steps = [];
  let sessionId = null;
  let appVersion = null;
  let sanitizationVersion = null;
  let environment = null;
  let model = null;
  const turns = new Map();
  const callsByKey = new Map();
  const approvals = new Map();
  const roundReasoning = new Map();
  const roundRequestIdx = new Map();
  const stepsByKey = new Map();
  const pendingFileChanges = new Map();
  const pendingAnnotations = [];
  let activeTurnId = null;
  let activeTurnKey = null;
  let turnInstanceSeq = 0;
  let prevNumericSeq = null;
  let sessionHasSequenceGap = false;
  let sessionHasMultimodal = false;

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const { type, data = {}, ts } = event;

    if (type === 'session.start') {
      if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
        prevNumericSeq = event.seq;
      }
    } else if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
      if (prevNumericSeq === null) {
        if (event.seq > 1) sessionHasSequenceGap = true;
      } else if (event.seq !== prevNumericSeq + 1) {
        sessionHasSequenceGap = true;
      }
      prevNumericSeq = event.seq;
    } else if (prevNumericSeq !== null) {
      sessionHasSequenceGap = true;
    }
    if (eventContainsMultimodalMedia(event)) {
      sessionHasMultimodal = true;
    }

    if (type === 'session.start') {
      sessionId = event.sessionId || sessionId;
      appVersion = data.appVersion || appVersion;
      sanitizationVersion = data.sanitizationVersion ?? sanitizationVersion;
      environment = data.environment || environment;
      model = data.model || model;
      activeTurnId = null;
      activeTurnKey = null;
      continue;
    }
    if (type === 'turn.start') {
      turnInstanceSeq += 1;
      const turnId = event.turnId ?? 0;
      const turnKey = event.turnId != null ? `id:${event.turnId}` : `anon:${turnInstanceSeq}`;
      activeTurnId = turnId;
      activeTurnKey = turnKey;
      turns.set(turnKey, {
        turnId,
        status: 'incomplete',
        userGoal: userPartsToText(data.parts),
        steers: [],
        clarifications: [],
        failedPaths: new Map(),
        steps: [],
      });
      continue;
    }
    if (type === 'turn.end') {
      const endKey = event.turnId != null ? `id:${event.turnId}` : activeTurnKey;
      const endingTurn = endKey ? turns.get(endKey) : null;
      if (endingTurn) {
        endingTurn.status = data.status || 'completed';
      }
      activeTurnId = null;
      activeTurnKey = null;
      continue;
    }
    const resolvedTurnKey = event.turnId != null ? `id:${event.turnId}` : (activeTurnKey ?? 'id:0');
    if (type === 'turn.steer') {
      const turn = turns.get(resolvedTurnKey);
      const notes = Array.isArray(data.notes) ? data.notes.map(String).filter(Boolean) : [];
      const steerRound = typeof event.round === 'number' && Number.isFinite(event.round) ? event.round : null;
      if (turn && notes.length) {
        for (const note of notes) turn.steers.push({ text: note, round: steerRound });
      }
      continue;
    }
    if (type === 'tool.result' && data.tool === 'ask_user' && data.status === 'ok') {
      const turn = turns.get(resolvedTurnKey);
      const askRound = typeof event.round === 'number' && Number.isFinite(event.round) ? event.round : null;
      if (turn && data.result?.answer) {
        turn.clarifications.push({
          question: data.question || data.result?.question || '',
          answer: String(data.result.answer),
          source: data.source || data.result?.source || 'user',
          round: askRound,
        });
      }
      continue;
    }
    if (type === 'model.response') {
      const round = event.round ?? 0;
      roundReasoning.set(`${resolvedTurnKey}:${round}`, {
        thoughts: typeof data.thoughts === 'string' ? data.thoughts : '',
        text: typeof data.text === 'string' ? data.text : '',
      });
      if (Array.isArray(data.toolCalls)) {
        data.toolCalls.forEach((call, idx) => {
          if (editToolNames.has(call?.name)) {
            const key = `${resolvedTurnKey}:${round}:${idx}`;
            if (!callsByKey.has(key)) callsByKey.set(key, { tool: call.name, args: call.args ?? {} });
          }
        });
      }
      continue;
    }
    if (type === 'tool.call' && editToolNames.has(data.tool)) {
      const key = `${resolvedTurnKey}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      callsByKey.set(key, { tool: data.tool, args: data.args ?? {} });
      continue;
    }
    if (type === 'tool.approval' && editToolNames.has(data.tool)) {
      const key = `${resolvedTurnKey}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      approvals.set(key, { decision: data.decision || null, durationMs: data.durationMs ?? null });
      continue;
    }
    if (type === 'file.changes' && editToolNames.has(data.tool)) {
      const key = `${resolvedTurnKey}:${event.round ?? 0}:${event.callIndex ?? 0}`;
      const changeSummary = {
        mode: data.mode || null,
        summary: data.summary || null,
        files: Array.isArray(data.files) ? data.files : [],
        totalDiffBytes: data.totalDiffBytes ?? 0,
        diffTruncated: Boolean(data.diffTruncated),
      };
      const existing = stepsByKey.get(key);
      if (existing) existing.fileChanges = changeSummary;
      else pendingFileChanges.set(key, changeSummary);
      continue;
    }
    if (type === 'tool.result' && editToolNames.has(data.tool)) {
      const turnId = event.turnId ?? activeTurnId ?? 0;
      const hasRound = typeof event.round === 'number' && Number.isFinite(event.round);
      const round = hasRound ? event.round : 0;
      const callIndex = event.callIndex ?? 0;
      const key = `${resolvedTurnKey}:${round}:${callIndex}`;
      let turn = turns.get(resolvedTurnKey);
      if (!turn) {
        turn = { turnId, status: 'incomplete', userGoal: '', steers: [], clarifications: [], failedPaths: new Map(), steps: [] };
        turns.set(resolvedTurnKey, turn);
      }
      const reason = roundReasoning.get(`${resolvedTurnKey}:${round}`) || { thoughts: '', text: '' };
      const callInfo = callsByKey.get(key) || { tool: data.tool, args: data.args ?? {} };
      const approval = approvals.get(key) || null;
      const targetPath = data.path || callInfo.args?.path || callInfo.args?.to || null;
      const skipped = data.status === 'skipped';
      const succeeded = data.status === 'ok';
      const editChange = data.change ?? data.result?.change ?? null;
      const isNoOpEdit = Boolean(editChange === 'unchanged' || data.changed === false || data.result?.changed === false);
      const prevFailedRound = targetPath && turn.failedPaths.has(targetPath) ? turn.failedPaths.get(targetPath) : undefined;
      const firstTry = targetPath
        ? (prevFailedRound === undefined || !isVisibleForRound(prevFailedRound, round, hasRound))
        : true;
      if (!succeeded && !skipped && targetPath) {
        const failRound = hasRound ? round : null;
        if (prevFailedRound === undefined || (failRound !== null && (prevFailedRound === null || failRound < prevFailedRound))) {
          turn.failedPaths.set(targetPath, failRound);
        }
      }
      const visibleSteers = turn.steers
        .filter(s => isVisibleForRound(s.round, round, hasRound))
        .map(s => s.text);
      const visibleClarifications = turn.clarifications
        .filter(c => isVisibleForRound(c.round, round, hasRound))
        .map(({ question, answer, source }) => ({ question, answer, source: source || 'user' }));
      const goalParts = [
        turn.userGoal,
        ...visibleSteers.map(s => `[Mid-turn user steering]: ${s}`),
        ...visibleClarifications.map(c => `[${c.source === 'autonomous' ? 'Autonomous plan answer' : 'User answer'} to "${c.question}"]: ${c.answer}`),
      ].filter(Boolean);

      const step = {
        schema: editStepSchemaVersion,
        sessionId: event.sessionId || sessionId,
        appVersion,
        sanitizationVersion,
        ts: ts || null,
        turnId,
        round,
        callIndex,
        model,
        environment,
        userGoal: goalParts.join('\n'),
        ...(visibleSteers.length ? { steers: visibleSteers } : {}),
        ...(visibleClarifications.length ? { clarifications: visibleClarifications } : {}),
        reasoning: reason.thoughts,
        assistantMessage: reason.text,
        tool: data.tool,
        path: targetPath,
        args: callInfo.args,
        approval: approval?.decision ?? null,
        status: data.status || null,
        succeeded,
        turnStatus: turn?.status ?? null,
        ...(editChange ? { change: editChange } : {}),
        ...(isNoOpEdit ? { noOp: true } : {}),
        firstTry,
        error: data.error ?? null,
        diagnostics: data.diagnostics ?? null,
        durationMs: data.durationMs ?? null,
        fileChanges: pendingFileChanges.get(key) ?? null,
        annotations: [],
      };
      stepsByKey.set(key, step);
      steps.push(step);
      if (Array.isArray(turn.steps)) turn.steps.push(step);
      continue;
    }
    if (type === 'turn.annotation') {
      pendingAnnotations.push({
        turnId: event.turnId ?? data.turnId ?? null,
        label: data.label || null,
        note: data.note || null,
        ts: ts || null,
      });
    }
  }

  for (const turn of turns.values()) {
    for (const step of turn.steps || []) {
      step.turnStatus = turn.status;
    }
  }
  if (sessionHasSequenceGap || sessionHasMultimodal) {
    for (const step of steps) {
      if (sessionHasSequenceGap) step.sessionHasSequenceGap = true;
      if (sessionHasMultimodal) step.sessionHasMultimodal = true;
    }
  }
  for (const annotation of pendingAnnotations) {
    for (const step of steps) {
      if (annotation.turnId === null || step.turnId === annotation.turnId) {
        step.annotations.push(annotation);
      }
    }
  }
  return steps;
}

export function buildEditSteps(events) {
  const buckets = partitionEventsBySession(events);
  const all = [];
  for (const bucket of buckets) {
    all.push(...buildEditStepsForSession(bucket.events));
  }
  return all;
}

const preferenceStopwords = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'your', 'you', 'can', 'could', 'would',
  'should', 'please', 'just', 'now', 'then', 'about', 'what', 'how', 'why', 'when', 'where', 'have',
  'has', 'had', 'are', 'was', 'were', 'not', 'but', 'all', 'any', 'use', 'using', 'make', 'let',
]);

const explicitUndoRetryPattern = /\b(?:retry|try\s+again|redo|re-do|fix\s+(?:it|that|this)(?:\s+(?:again|differently|properly|instead))?|same\s+file|that\s+change|different\s+approach|do\s+it\s+again|previous\s+change|instead\s+of\s+(?:that|editing|changing|using)|after\s+(?:the\s+)?undo|since\s+i\s+undid)\b/i;

const explicitReviewResolutionPattern = /\b(?:review(?:er)?|feedback|critique|codex|claude|issue|issues|suggestion|suggestions|finding|findings|address(?:ed|ing)?\s+(?:the\s+)?(?:review|feedback|comment|issue)|fix(?:ed|ing)?\s+(?:the\s+)?(?:review|issue|bug|comment))\b/i;

const reviewBoilerplateStopwords = new Set(['verdict', 'issues', 'issue', 'suggestions', 'suggestion', 'lgtm', 'review', 'reviewer']);

const additiveSteerPattern = /^\s*(?:also|and(?:\s+also)?|plus|in\s+addition|additionally|while\s+you(?:'re|\s+are)\s+at\s+it|next|then|after\s+that|once\s+done|oh\s+and|btw|by\s+the\s+way|please\s+also|remember\s+to|make\s+sure\s+to\s+also|(?:don'?t|do\s+not)\s+forget\b)\b/i;

const correctiveSteerPattern = /\b(?:stop|wait|no\b|don'?t(?!\s+forget)|do\s+not(?!\s+forget)|never|avoid|instead|wrong|incorrect|revert|undo|cancel|skip|drop|remove|keep\s+it|too\s+(?:much|big|complex|verbose)|not\s+that|actually\s+(?:use|do|keep|don'?t|make)|change\s+(?:that|it|approach)|switch\s+to|prefer|rather\s+than|minimal)\b/i;

function classifySteerIntent(steerText) {
  const text = String(steerText || '').trim();
  if (!text) return { emit: false, intent: 'empty', confidence: 'none' };
  const isAdditive = additiveSteerPattern.test(text);
  const isCorrective = correctiveSteerPattern.test(text);
  if (isAdditive && !isCorrective) {
    return { emit: false, intent: 'additive', confidence: 'none' };
  }
  if (isCorrective) {
    return { emit: true, intent: 'corrective', confidence: 'high' };
  }
  return { emit: true, intent: 'guidance', confidence: 'low' };
}

const trivialInspectShellCommands = new Set([
  'pwd', 'ls', 'll', 'la', 'dir', 'whoami', 'id', 'uname', 'hostname', 'date', 'cal',
  'env', 'printenv', 'echo', 'printf', 'true', 'false', 'which', 'whereis', 'type',
  'ps', 'df', 'du', 'free', 'uptime', 'cat', 'head', 'tail', 'less', 'more', 'wc',
  'stat', 'file', 'tree',
]);

const runnerShellCommands = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'npx', 'git', 'docker', 'kubectl', 'cargo', 'go',
  'helm', 'terraform', 'gh', 'brew', 'apt', 'apt-get', 'systemctl', 'service',
  'pip', 'pip3', 'uv', 'poetry', 'make', 'python', 'python3', 'node', 'tsx', 'ts-node',
  'ruby', 'bash', 'sh', 'zsh',
]);

const packageManagerCommands = new Set(['npm', 'pnpm', 'yarn', 'bun']);

function tokenizeShellForLineage(command) {
  const tokens = [];
  const src = String(command || '').trim();
  let cur = '';
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < src.length) {
        cur += src[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length) {
      cur += src[++i];
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      tokens.push('__SEP__');
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&') {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      if ((ch === '|' || ch === '&') && src[i + 1] === ch) i++;
      tokens.push('__SEP__');
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function summarizeShellCommandForLineage(command) {
  const rawTokens = tokenizeShellForLineage(command);
  const segments = [];
  let current = [];
  for (const tok of rawTokens) {
    if (tok === '__SEP__') {
      if (current.length) segments.push(current);
      current = [];
    } else {
      current.push(tok);
    }
  }
  if (current.length) segments.push(current);
  if (!segments.length) return null;

  const wrappers = new Set(['sudo', 'env', 'command', 'nohup', 'nice', 'time', 'stdbuf']);
  const parsedSegments = [];
  for (const seg of segments) {
    let idx = 0;
    while (idx < seg.length) {
      const t = seg[idx];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
        idx++;
        continue;
      }
      const lower = basename(t).toLowerCase();
      if (wrappers.has(lower)) {
        idx++;
        continue;
      }
      if (lower === 'timeout' && idx + 1 < seg.length) {
        idx += 2;
        continue;
      }
      break;
    }
    if (idx >= seg.length) continue;
    const executable = basename(seg[idx]).toLowerCase();
    const rest = seg.slice(idx + 1);
    const nonFlags = [];
    let scriptTarget = null;
    const flagsWithValue = new Set([
      '--prefix', '-C', '--cwd', '--dir', '--registry', '--tag', '--config',
      '-o', '--output', '-t', '--target', '-p', '--port', '-n', '--namespace', '-u', '--user',
      '-m', '--message', '--env', '--mode', '--format', '--filter', '--workspace', '-w',
      '--cache', '--store-dir', '--context', '--kubeconfig', '--project', '--profile',
    ]);
    const fileDashFTools = new Set(['docker', 'kubectl', 'make', 'tar', 'sed', 'awk', 'grep', 'ssh', 'tail', 'compose']);
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--') continue;
      if (arg === '-m' && (executable === 'python' || executable === 'python3') && i + 1 < rest.length) {
        nonFlags.push(rest[++i]);
        continue;
      }
      if ((arg === '-c' || arg === '-e') && ['python', 'python3', 'node', 'bash', 'sh', 'zsh', 'ruby'].includes(executable)) {
        i++;
        continue;
      }
      if (arg.startsWith('--file=') && arg.length > '--file='.length) {
        nonFlags.push(arg.slice('--file='.length));
        continue;
      }
      if (arg.startsWith('-f') && arg.length > 2 && !arg.startsWith('--') && fileDashFTools.has(executable)) {
        nonFlags.push(arg.slice(2));
        continue;
      }
      if (((arg === '-f' && fileDashFTools.has(executable)) || arg === '--file') && i + 1 < rest.length) {
        nonFlags.push(rest[++i]);
        continue;
      }
      if (flagsWithValue.has(arg) && i + 1 < rest.length) {
        i++;
        continue;
      }
      if (arg.startsWith('-')) continue;
      nonFlags.push(arg);
    }
    let subcommand = null;
    let targetArgs = nonFlags;
    if (packageManagerCommands.has(executable)) {
      if (nonFlags[0] === 'run' || nonFlags[0] === 'exec' || nonFlags[0] === 'dlx') {
        subcommand = nonFlags[1] ? nonFlags[1].toLowerCase() : nonFlags[0].toLowerCase();
        scriptTarget = nonFlags[1] ? nonFlags[1].toLowerCase() : null;
        targetArgs = nonFlags.slice(2);
      } else if (nonFlags[0]) {
        subcommand = nonFlags[0].toLowerCase();
        scriptTarget = subcommand;
        targetArgs = nonFlags.slice(1);
      }
    } else if (runnerShellCommands.has(executable)) {
      if (nonFlags[0]) {
        subcommand = nonFlags[0].toLowerCase();
        targetArgs = nonFlags.slice(1);
      }
    }
    const targets = new Set();
    for (const arg of targetArgs) {
      let cleaned = arg.trim().replace(/\/+$/, '').toLowerCase();
      if (packageManagerCommands.has(executable) && cleaned.includes('@') && !cleaned.startsWith('@')) {
        cleaned = cleaned.slice(0, cleaned.indexOf('@'));
      }
      if (cleaned && cleaned !== '.' && cleaned !== '..' && cleaned !== '*' && cleaned !== '-') {
        targets.add(cleaned);
      }
    }
    const setupCommands = new Set(['cd', 'pushd', 'popd', 'export', 'unset', 'set', 'shopt', 'umask', 'source', '.', 'mkdir']);
    const readOnlyGitSubcommands = new Set(['status', 'diff', 'log', 'branch', 'show', 'rev-parse', 'ls-files', 'describe', 'tag']);
    const isTrivial = trivialInspectShellCommands.has(executable) ||
      (executable === 'git' && subcommand && readOnlyGitSubcommands.has(subcommand));
    parsedSegments.push({
      executable,
      subcommand,
      scriptTarget,
      targets,
      isSetup: setupCommands.has(executable),
      isTrivialInspect: isTrivial,
      isRunner: runnerShellCommands.has(executable),
      isPackageManager: packageManagerCommands.has(executable),
    });
  }
  const nonSetup = parsedSegments.filter(s => !s.isSetup);
  const nonTrivial = nonSetup.filter(s => !s.isTrivialInspect);
  const effective = nonTrivial.length ? nonTrivial : (nonSetup.length ? nonSetup : parsedSegments);
  return effective.length ? effective : null;
}

function shellTargetsOverlap(targetsA, targetsB) {
  for (const a of targetsA) {
    for (const b of targetsB) {
      if (a === b) return true;
      if (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
      if ((a.startsWith('http://') || a.startsWith('https://')) && (b.startsWith('http://') || b.startsWith('https://'))) {
        try {
          const ua = new URL(a);
          const ub = new URL(b);
          if (ua.host === ub.host && (ua.pathname === ub.pathname || ua.pathname.startsWith(ub.pathname) || ub.pathname.startsWith(ua.pathname))) {
            return true;
          }
        } catch {}
      }
    }
  }
  return false;
}

function matchDeclinedShellApprovalLineage(declinedCommand, approvedCommand) {
  const decSegs = summarizeShellCommandForLineage(declinedCommand);
  const appSegs = summarizeShellCommandForLineage(approvedCommand);
  if (!decSegs || !appSegs) return { matched: false, reason: 'missing_shell_command', confidence: 'none' };

  const decAllTrivial = decSegs.every(s => s.isTrivialInspect);
  const appAllTrivial = appSegs.every(s => s.isTrivialInspect);
  if (appAllTrivial && !decAllTrivial) {
    return { matched: false, reason: 'unrelated_shell_inspection', confidence: 'none' };
  }

  const matchSegmentPair = (d, a) => {
    if (a.isTrivialInspect && !d.isTrivialInspect) return null;
    if (d.isPackageManager && a.isPackageManager && d.scriptTarget && a.scriptTarget && d.scriptTarget === a.scriptTarget) {
      if (d.targets.size > 0 && a.targets.size > 0 && !shellTargetsOverlap(d.targets, a.targets)) {
        return null;
      }
      return { matched: true, reason: 'same_shell_action', confidence: 'high' };
    }
    if (d.executable === a.executable) {
      if (d.isRunner) {
        if (d.subcommand && a.subcommand && d.subcommand === a.subcommand) {
          if (d.targets.size > 0 && a.targets.size > 0 && !shellTargetsOverlap(d.targets, a.targets)) {
            return null;
          }
          return { matched: true, reason: 'same_shell_action', confidence: 'high' };
        }
        if (d.targets.size > 0 && a.targets.size > 0 && shellTargetsOverlap(d.targets, a.targets)) {
          return { matched: true, reason: 'shared_shell_target', confidence: 'medium' };
        }
        return null;
      }
      if (d.targets.size === 0 || a.targets.size === 0 || shellTargetsOverlap(d.targets, a.targets)) {
        return { matched: true, reason: 'same_shell_action', confidence: 'high' };
      }
    } else if (!d.isTrivialInspect && !a.isTrivialInspect && d.targets.size > 0 && a.targets.size > 0 && shellTargetsOverlap(d.targets, a.targets)) {
      return { matched: true, reason: 'shared_shell_target', confidence: 'medium' };
    }
    return null;
  };

  // For compound commands (e.g. `npm test && npm run build` vs `npm test && npm publish`,
  // or `npm test` vs `npm test && npm publish`), require the final (primary) non-trivial actions to match.
  if (decSegs.length > 1 || appSegs.length > 1) {
    const primaryMatch = matchSegmentPair(decSegs.at(-1), appSegs.at(-1));
    return primaryMatch || { matched: false, reason: 'unrelated_shell_command', confidence: 'none' };
  }

  for (const d of decSegs) {
    for (const a of appSegs) {
      const m = matchSegmentPair(d, a);
      if (m) return m;
    }
  }
  return { matched: false, reason: 'unrelated_shell_command', confidence: 'none' };
}

function extractTurnDiffInfoByPath(turn) {
  const byPath = new Map();
  const addDiff = (path, diffText) => {
    if (!path || typeof diffText !== 'string' || !diffText.trim()) return;
    const key = String(path);
    let entry = byPath.get(key);
    if (!entry) {
      entry = { ranges: [], tokens: new Set() };
      byPath.set(key, entry);
    }
    for (const m of diffText.matchAll(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/gm)) {
      const aStart = Number(m[1]);
      const aCount = m[2] !== undefined ? Number(m[2]) : 1;
      const aEnd = aStart + Math.max(0, aCount - 1);
      entry.ranges.push([aStart, aEnd]);
    }
    for (const line of diffText.split('\n')) {
      if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) {
        for (const tm of line.slice(1).toLowerCase().matchAll(/[a-z_][a-z0-9_]{2,}/g)) {
          if (!preferenceStopwords.has(tm[0])) entry.tokens.add(tm[0]);
        }
      }
    }
  };
  for (const f of turn?.netPatch?.files || []) {
    if (f?.path && f?.diff) addDiff(f.path, f.diff);
  }
  for (const fc of turn?.fileChanges || []) {
    for (const f of fc?.files || []) {
      if (f?.path && f?.diff) addDiff(f.path, f.diff);
    }
  }
  return byPath;
}

function compareSharedFileEditRegions(turnA, turnB, sharedFiles) {
  const infoA = extractTurnDiffInfoByPath(turnA);
  const infoB = extractTurnDiffInfoByPath(turnB);
  let sawComparable = false;
  for (const filePath of sharedFiles) {
    const a = infoA.get(filePath);
    const b = infoB.get(filePath);
    if (!a || !b) continue;
    if (a.ranges.length && b.ranges.length) {
      sawComparable = true;
      for (const [aStart, aEnd] of a.ranges) {
        for (const [bStart, bEnd] of b.ranges) {
          if (aStart <= bEnd + 3 && bStart <= aEnd + 3) return true;
        }
      }
    } else if (a.tokens.size && b.tokens.size) {
      sawComparable = true;
      for (const t of a.tokens) {
        if (b.tokens.has(t)) return true;
      }
    }
  }
  return sawComparable ? false : null;
}

function buildPathWordSet(paths) {
  const set = new Set();
  for (const p of paths) {
    const norm = String(p || '').toLowerCase();
    if (!norm) continue;
    set.add(norm);
    const base = basename(norm);
    if (base) {
      set.add(base);
      const ext = extname(base);
      if (ext && base.length > ext.length) set.add(base.slice(0, -ext.length));
    }
    for (const part of norm.split(/[\\/._-]+/)) {
      if (part.length >= 3) set.add(part);
    }
  }
  return set;
}

function extractTurnMutatedPaths(turn, extraFiles = []) {
  const paths = new Set();
  for (const f of extraFiles || []) {
    if (f?.path) paths.add(String(f.path));
  }
  for (const f of turn?.netPatch?.files || []) {
    if (f?.path) paths.add(String(f.path));
  }
  for (const fc of turn?.fileChanges || []) {
    for (const f of fc?.files || []) {
      if (f?.path) paths.add(String(f.path));
    }
  }
  for (const r of turn?.rounds || []) {
    const okIds = new Set();
    const failedIds = new Set();
    for (const tr of r?.toolResults || []) {
      if (!tr?.tool_call_id) continue;
      if (tr.status === 'ok') okIds.add(tr.tool_call_id);
      else failedIds.add(tr.tool_call_id);
    }
    for (const tc of r?.toolCalls || []) {
      const name = tc?.function?.name;
      if (!editToolNames.has(name)) continue;
      if (tc.id && failedIds.has(tc.id)) continue;
      if ((okIds.size > 0 || failedIds.size > 0) && tc.id && !okIds.has(tc.id)) continue;
      try {
        const parsed = JSON.parse(tc.function.arguments || '{}');
        if (parsed?.path) paths.add(String(parsed.path));
        if (parsed?.to) paths.add(String(parsed.to));
        if (parsed?.from) paths.add(String(parsed.from));
      } catch {
        // ignore malformed args
      }
    }
  }
  return paths;
}

function extractPromptKeywords(text) {
  const words = new Set();
  for (const m of String(text || '').toLowerCase().matchAll(/[a-z0-9_.-]{3,}/g)) {
    const w = m[0];
    if (!preferenceStopwords.has(w)) words.add(w);
  }
  return words;
}

function matchUndoRetryLineage(undoneTurn, candidateTurn, undoEvent) {
  const rejectedPaths = extractTurnMutatedPaths(undoneTurn, undoEvent?.files);
  const candidateMutatedPaths = extractTurnMutatedPaths(candidateTurn);
  const sharedFiles = [...rejectedPaths].filter(p => candidateMutatedPaths.has(p));
  const candidateHasEdits = candidateMutatedPaths.size > 0;
  const candPromptLower = String(candidateTurn?.userPrompt || '').toLowerCase();
  const explicitRetry = explicitUndoRetryPattern.test(candPromptLower);
  const rejWords = extractPromptKeywords(undoneTurn?.userPrompt);
  const candWords = extractPromptKeywords(candidateTurn?.userPrompt);
  let overlap = 0;
  const sharedPathWords = buildPathWordSet(sharedFiles);
  let nonPathOverlap = 0;
  for (const w of candWords) {
    if (rejWords.has(w)) {
      overlap++;
      if (!sharedPathWords.has(w)) nonPathOverlap++;
    }
  }
  if (sharedFiles.length > 0) {
    const regionOverlap = compareSharedFileEditRegions(undoneTurn, candidateTurn, sharedFiles);
    if (explicitRetry || nonPathOverlap >= 1 || regionOverlap === true) {
      return { matched: true, reason: 'shared_files', sharedFiles, confidence: 'high' };
    }
    if (regionOverlap === false) {
      return { matched: false, reason: 'disjoint_section_same_file', sharedFiles, confidence: 'none' };
    }
    const rejTopicCount = [...rejWords].filter(w => !sharedPathWords.has(w)).length;
    const candTopicCount = [...candWords].filter(w => !sharedPathWords.has(w)).length;
    if (rejTopicCount >= 2 && candTopicCount >= 2) {
      return { matched: false, reason: 'unrelated_same_file', sharedFiles, confidence: 'none' };
    }
    return { matched: true, reason: 'shared_files', sharedFiles, confidence: 'medium' };
  }
  const mentionsUndonePath = [...rejectedPaths].some(p => {
    const norm = p.toLowerCase();
    const base = basename(p).toLowerCase();
    return (norm && candPromptLower.includes(norm)) || (base.length >= 3 && candPromptLower.includes(base));
  });
  if (explicitRetry) {
    return {
      matched: true,
      reason: 'explicit_retry',
      sharedFiles: [],
      confidence: candidateHasEdits || mentionsUndonePath || overlap >= 1 ? 'high' : 'medium',
    };
  }
  if (candidateHasEdits && (overlap >= 2 || mentionsUndonePath)) {
    return { matched: true, reason: 'prompt_overlap_edit', sharedFiles: [], confidence: 'medium' };
  }
  return { matched: false, reason: 'unrelated_followup', sharedFiles: [], confidence: 'none' };
}

function matchReviewerResolutionLineage(rev, rejectedTurn, chosenTurn) {
  const rejectedPaths = extractTurnMutatedPaths(rejectedTurn);
  const chosenPaths = extractTurnMutatedPaths(chosenTurn);
  const sharedFiles = [...rejectedPaths].filter(p => chosenPaths.has(p));
  const chosenPromptLower = String(chosenTurn?.userPrompt || '').toLowerCase();
  const explicitReviewFix = explicitReviewResolutionPattern.test(chosenPromptLower);
  const rejWords = extractPromptKeywords(rejectedTurn?.userPrompt);
  const chosenWords = extractPromptKeywords(chosenTurn?.userPrompt);
  const critiqueWords = new Set(
    [...extractPromptKeywords(rev?.text)].filter(w => !reviewBoilerplateStopwords.has(w)),
  );
  let critiqueOverlap = 0;
  let promptOverlap = 0;
  const sharedPathWords = buildPathWordSet(sharedFiles);
  let nonPathPromptOverlap = 0;
  for (const w of chosenWords) {
    if (critiqueWords.has(w)) critiqueOverlap++;
    if (rejWords.has(w)) {
      promptOverlap++;
      if (!sharedPathWords.has(w)) nonPathPromptOverlap++;
    }
  }
  const mentionsRejectedPath = [...rejectedPaths].some(p => {
    const norm = p.toLowerCase();
    const base = basename(p).toLowerCase();
    return (norm && chosenPromptLower.includes(norm)) || (base.length >= 3 && chosenPromptLower.includes(base));
  });
  if (sharedFiles.length > 0) {
    const regionOverlap = compareSharedFileEditRegions(rejectedTurn, chosenTurn, sharedFiles);
    if (explicitReviewFix || critiqueOverlap >= 1 || nonPathPromptOverlap >= 1 || regionOverlap !== false) {
      return { matched: true, reason: 'reviewer_lgtm_resolution', sharedFiles, confidence: 'high' };
    }
    return { matched: false, reason: 'unrelated_reviewer_turn', sharedFiles, confidence: 'none' };
  }
  if (explicitReviewFix && (critiqueOverlap >= 1 || promptOverlap >= 1 || mentionsRejectedPath || chosenPaths.size > 0)) {
    return {
      matched: true,
      reason: 'reviewer_lgtm_resolution',
      sharedFiles: [],
      confidence: (critiqueOverlap >= 1 || mentionsRejectedPath) ? 'high' : 'medium',
    };
  }
  if (critiqueOverlap >= 2 || (chosenPaths.size > 0 && (critiqueOverlap >= 1 || promptOverlap >= 2 || mentionsRejectedPath))) {
    return { matched: true, reason: 'reviewer_prompt_resolution', sharedFiles: [], confidence: 'medium' };
  }
  return { matched: false, reason: 'unrelated_reviewer_turn', sharedFiles: [], confidence: 'none' };
}

function buildPreferencePairsForSession(events, { includeSteerConditioned, strictDpo = false } = {}) {
  const emitSteerPairs = includeSteerConditioned !== undefined ? Boolean(includeSteerConditioned) : !strictDpo;
  const pairs = [];
  let sessionId = null;
  let appVersion = null;
  let sanitizationVersion = null;
  let model = null;
  let environment = null;
  let systemInstruction = null;
  let historyMessages = [];
  let preTurnHistoryCheckpoint = null;
  let lastCompletedRoundHistoryCheckpoint = null;
  let expectedRoundCallCount = 0;
  let expectedRoundCallIds = null;
  let activeTurnId = null;
  let activeTurnStartIdx = -1;
  let activeTurnPrompt = null;
  let segmentHadAuditPause = false;
  let segmentMissingResumedContext = false;
  const turns = new Map();
  const callIdMap = new Map();
  const reviews = [];
  const undos = [];
  const undoneTurnIds = new Set();
  const backgroundExits = [];
  let eventSeq = 0;
  let pendingRoundTools = [];
  let pendingRoundKey = null;

  function flushPendingPrefTools() {
    if (!pendingRoundTools.length) return;
    pendingRoundTools.sort((a, b) => (a.callIndex - b.callIndex) || (a.seq - b.seq));
    const count = pendingRoundTools.length;
    const hadCancelled = pendingRoundTools.some(item => item.status === 'cancelled');
    const seenRoundIds = new Set();
    let allExpectedMatched = Boolean(expectedRoundCallIds && expectedRoundCallIds.size > 0 && count === expectedRoundCallCount);
    for (const item of pendingRoundTools) {
      historyMessages.push(item.msg);
      if (item.roundObj) {
        item.roundObj.toolResults.push({
          tool_call_id: item.msg.tool_call_id,
          name: item.msg.name,
          status: item.status,
          result: item.parsedResult,
        });
      }
      const tid = item.msg?.tool_call_id;
      if (allExpectedMatched) {
        if (!tid || !expectedRoundCallIds.has(tid) || seenRoundIds.has(tid)) {
          allExpectedMatched = false;
        } else {
          seenRoundIds.add(tid);
        }
      }
    }
    if (!hadCancelled && allExpectedMatched && seenRoundIds.size === expectedRoundCallIds.size) {
      lastCompletedRoundHistoryCheckpoint = historyMessages.map(m => ({ ...m }));
    }
    pendingRoundTools = [];
    pendingRoundKey = null;
    expectedRoundCallCount = 0;
    expectedRoundCallIds = null;
  }

  function emitPairsForSegment() {
    flushPendingPrefTools();
    if (segmentMissingResumedContext) {
      turns.clear();
      callIdMap.clear();
      reviews.length = 0;
      undos.length = 0;
      undoneTurnIds.clear();
      backgroundExits.length = 0;
      preTurnHistoryCheckpoint = null;
      lastCompletedRoundHistoryCheckpoint = null;
      expectedRoundCallCount = 0;
      expectedRoundCallIds = null;
      activeTurnId = null;
      activeTurnStartIdx = -1;
      activeTurnPrompt = null;
      segmentHadAuditPause = false;
      segmentMissingResumedContext = false;
      return;
    }
    const serializeRounds = rounds => rounds.map(r => ({
      round: r.round,
      text: r.text,
      thoughts: r.thoughts,
      toolCalls: r.toolCalls,
      toolResults: r.toolResults,
    }));

    // 1. Reviewer loop pairs: (issues/suggestions turn -> reviewer critique -> subsequent lgtm fix turn started after review).
    for (let i = 0; i < reviews.length - 1; i++) {
      const rev = reviews[i];
      if (rev.verdict !== 'issues' && rev.verdict !== 'suggestions') continue;
      const nextRev = reviews[i + 1];
      if (nextRev.verdict !== 'lgtm') continue;
      const rejectedTurnId = rev.turnIds.at(-1);
      const chosenTurnId = nextRev.turnIds.at(-1);
      const rejectedTurn = rejectedTurnId != null ? turns.get(rejectedTurnId) : null;
      const chosenTurn = chosenTurnId != null ? turns.get(chosenTurnId) : null;
      if (!rejectedTurn || !chosenTurn || rejectedTurnId === chosenTurnId) continue;
      if (chosenTurn.startSeq <= rev.seq || chosenTurn.status !== 'completed' || chosenTurn.truncated || rejectedTurn.hadAuditPause || chosenTurn.hadAuditPause) continue;
      const revLineage = matchReviewerResolutionLineage(rev, rejectedTurn, chosenTurn);
      if (!revLineage.matched) continue;
      pairs.push({
        schema: preferencePairSchemaVersion,
        source: 'reviewer_loop',
        conditioning: 'critique_conditioned',
        sameDecisionContext: false,
        dpoEligible: true,
        sessionId,
        appVersion,
        sanitizationVersion,
        model,
        environment,
        prompt: rejectedTurn.userPrompt,
        contextMessages: rejectedTurn.contextMessages,
        critique: rev.text,
        critiqueBackend: rev.backend,
        critiqueVerdict: rev.verdict,
        lineage: {
          reason: revLineage.reason,
          ...(revLineage.sharedFiles.length ? { sharedFiles: revLineage.sharedFiles } : {}),
          confidence: revLineage.confidence,
        },
        rejected: {
          turnId: rejectedTurn.turnId,
          reply: rejectedTurn.finalReply,
          rounds: serializeRounds(rejectedTurn.rounds),
          fileChanges: rejectedTurn.fileChanges,
          ...(rejectedTurn.netPatch ? { netPatch: rejectedTurn.netPatch } : {}),
        },
        chosen: {
          turnId: chosenTurn.turnId,
          reply: chosenTurn.finalReply,
          rounds: serializeRounds(chosenTurn.rounds),
          fileChanges: chosenTurn.fileChanges,
          ...(chosenTurn.netPatch ? { netPatch: chosenTurn.netPatch } : {}),
        },
      });
    }

    // 2. Human mid-turn /steer & interactive declined-approval pairs.
    const toolCategory = t => (t === 'shell' ? 'shell' : editToolNames.has(t) ? 'edit' : String(t || ''));
    const resolveCallArgs = (turn, call) => {
      const hasPosKey = call.round !== null && call.round !== undefined && call.callIndex !== null && call.callIndex !== undefined;
      const byKey = hasPosKey ? (turn.callsByKey.get(`${call.round}:${call.callIndex}`) || null) : null;
      const canUseId = Boolean(call.callId && !turn.duplicateCallIds?.has(call.callId));
      const byId = canUseId ? (turn.callsById.get(call.callId) || null) : null;
      const info = byKey || byId;
      return info && info.args && typeof info.args === 'object' ? { ...info.args } : null;
    };
    const resolveCallResult = (turn, call) => {
      const hasPosKey = call.round !== null && call.round !== undefined && call.callIndex !== null && call.callIndex !== undefined;
      const byKey = hasPosKey ? (turn.resultsByKey.get(`${call.round}:${call.callIndex}`) || null) : null;
      const canUseId = Boolean(call.callId && !turn.duplicateCallIds?.has(call.callId));
      const byId = canUseId ? (turn.resultsById.get(call.callId) || null) : null;
      return byKey || byId || null;
    };
    const isSuccessfulApprovedCall = (turn, approved) => {
      const res = resolveCallResult(turn, approved);
      if (!res) return false;
      if (res.status !== 'ok') return false;
      if (editToolNames.has(approved.tool) && res.noOp) return false;
      if (approved.tool === 'shell') {
        if (res.background) {
          const matchExit = backgroundExits.find(bg => {
            if (bg.seq <= (res.seq ?? approved.seq)) return false;
            if (res.jobId && bg.jobId && res.jobId !== bg.jobId) return false;
            if (res.jobId && bg.jobId && res.jobId === bg.jobId) {
              return !res.callId || !bg.originCallId || res.callId === bg.originCallId;
            }
            return Boolean(res.callId && bg.originCallId && res.callId === bg.originCallId);
          });
          if (!matchExit || matchExit.status !== 'exited' || matchExit.exitCode !== 0) {
            return false;
          }
        } else {
          if (res.exitCode !== undefined && res.exitCode !== null && res.exitCode !== 0) {
            return false;
          }
          if (Array.isArray(res.backgroundJobs) && res.backgroundJobs.length > 0) {
            for (const bj of res.backgroundJobs) {
              const bjId = bj?.jobId || bj?.id || null;
              const matchExit = backgroundExits.find(bg => {
                if (bg.seq <= (res.seq ?? approved.seq)) return false;
                if (bjId && bg.jobId && bjId !== bg.jobId) return false;
                if (bjId && bg.jobId && bjId === bg.jobId) {
                  return !res.callId || !bg.originCallId || res.callId === bg.originCallId;
                }
                return Boolean(res.callId && bg.originCallId && res.callId === bg.originCallId);
              });
              if (!matchExit || matchExit.status !== 'exited' || matchExit.exitCode !== 0) {
                return false;
              }
            }
          }
        }
      }
      return true;
    };
    for (const turn of turns.values()) {
      if (turn.hadAuditPause) continue;
      if (emitSteerPairs) {
        for (const steer of turn.steers) {
          const beforeRounds = turn.rounds.filter(r => r.round <= steer.afterRound);
          const afterRounds = turn.rounds.filter(r => r.round > steer.afterRound);
          const steerText = steer.notes.join('\n');
          const steerClass = classifySteerIntent(steerText);
          if (steerClass.emit && beforeRounds.length && afterRounds.length && turn.status === 'completed' && !turn.truncated) {
            pairs.push({
              schema: preferencePairSchemaVersion,
              source: 'human_steer',
              conditioning: 'steer_conditioned',
              sameDecisionContext: false,
              dpoEligible: false,
              sessionId,
              appVersion,
              sanitizationVersion,
              model,
              environment,
              turnId: turn.turnId,
              prompt: turn.userPrompt,
              contextMessages: turn.contextMessages,
              ...(steer.postSteerContextMessages ? { chosenContextMessages: steer.postSteerContextMessages } : {}),
              critique: steerText,
              lineage: { reason: 'mid_turn_steer', steerIntent: steerClass.intent, confidence: steerClass.confidence },
              rejected: { rounds: serializeRounds(beforeRounds) },
              chosen: { rounds: serializeRounds(afterRounds), reply: turn.finalReply },
            });
          }
        }
      }
      if (turn.status === 'completed' && !turn.truncated && turn.declinedCalls.length && turn.approvedCalls.length) {
        const usedApprovedSeqs = new Set();
        for (const declined of turn.declinedCalls) {
          const declinedCat = toolCategory(declined.tool);
          const declinedArgs = resolveCallArgs(turn, declined);
          const declinedPath = declined.path ?? declinedArgs?.path ?? declinedArgs?.to ?? null;
          const declinedCommand = declined.command ?? (declined.tool === 'shell' ? declinedArgs?.command ?? null : null);
          let matchedLineage = null;
          const laterApproved = turn.approvedCalls.find(a => {
            if (usedApprovedSeqs.has(a.seq)) return false;
            if ((a.round ?? 0) <= (declined.round ?? 0) || a.seq <= declined.seq) return false;
            if (toolCategory(a.tool) !== declinedCat) return false;
            if (!isSuccessfulApprovedCall(turn, a)) return false;
            const aArgs = resolveCallArgs(turn, a);
            if (declinedCat === 'edit') {
              const aPath = a.path ?? aArgs?.path ?? aArgs?.to ?? null;
              if (!declinedPath || !aPath || aPath !== declinedPath) return false;
              matchedLineage = { reason: 'interactive_approval_retry', category: 'edit', confidence: 'high' };
              return true;
            }
            if (declinedCat === 'shell') {
              const aCommand = a.command ?? aArgs?.command ?? null;
              const shellMatch = matchDeclinedShellApprovalLineage(declinedCommand, aCommand);
              if (!shellMatch.matched) return false;
              matchedLineage = { reason: shellMatch.reason, category: 'shell', confidence: shellMatch.confidence };
              return true;
            }
            if (a.tool !== declined.tool) return false;
            matchedLineage = { reason: 'interactive_approval_retry', category: declinedCat, confidence: 'medium' };
            return true;
          });
          if (laterApproved && matchedLineage) {
            usedApprovedSeqs.add(laterApproved.seq);
            const approvedArgs = resolveCallArgs(turn, laterApproved);
            const approvedPath = laterApproved.path ?? approvedArgs?.path ?? approvedArgs?.to ?? null;
            const approvedCommand = laterApproved.command ?? (laterApproved.tool === 'shell' ? approvedArgs?.command ?? null : null);
            const interveningSteer = turn.steers.find(s =>
              s.afterRound >= (declined.round ?? 0) && s.afterRound < (laterApproved.round ?? 0),
            ) || null;
            const interveningClarification = (turn.clarifications || []).find(c =>
              (c.seq > declined.seq && c.seq < laterApproved.seq) ||
              (c.round >= (declined.round ?? 0) && c.round < (laterApproved.round ?? 0)),
            ) || null;
            const hasInterveningInstruction = Boolean(interveningSteer || interveningClarification);
            if (hasInterveningInstruction && !emitSteerPairs) continue;
            const sameDecisionContext = Boolean(
              !hasInterveningInstruction &&
              declined.round != null &&
              laterApproved.round != null &&
              laterApproved.round === declined.round + 1,
            );
            pairs.push({
              schema: preferencePairSchemaVersion,
              source: 'declined_approval',
              conditioning: interveningSteer
                ? 'steer_conditioned'
                : interveningClarification
                  ? 'clarification_conditioned'
                  : 'same_turn_retry',
              sameDecisionContext,
              dpoEligible: !hasInterveningInstruction,
              sessionId,
              appVersion,
              sanitizationVersion,
              model,
              environment,
              turnId: turn.turnId,
              prompt: turn.userPrompt,
              contextMessages: turn.contextMessages,
              ...(interveningSteer?.postSteerContextMessages ? { chosenContextMessages: interveningSteer.postSteerContextMessages } : {}),
              ...(interveningSteer
                ? { critique: interveningSteer.notes.join('\n') }
                : interveningClarification
                  ? { critique: interveningClarification.answer }
                  : {}),
              lineage: matchedLineage,
              rejected: {
                round: declined.round,
                ...(declined.callId ? { callId: declined.callId } : {}),
                tool: declined.tool,
                command: declinedCommand,
                path: declinedPath,
                ...(declinedArgs ? { args: declinedArgs } : {}),
              },
              chosen: {
                round: laterApproved.round,
                ...(laterApproved.callId ? { callId: laterApproved.callId } : {}),
                tool: laterApproved.tool,
                command: approvedCommand,
                path: approvedPath,
                ...(approvedArgs ? { args: approvedArgs } : {}),
              },
            });
          }
        }
      }
    }

    // 3. Human /undo pairs: undone turn paired ONLY with a related, clean completed retry turn started strictly AFTER the undo event.
    // Scan up to 3 clean completed follow-ups so a quick read-only inspection right after /undo does not swallow a subsequent retry.
    const turnList = [...turns.values()].sort((a, b) => a.startSeq - b.startSeq);
    for (const undo of undos) {
      const undoneTurn = undo.undoneTurnId != null ? turns.get(undo.undoneTurnId) : null;
      if (!undoneTurn || undoneTurn.hadAuditPause) continue;
      const candidates = turnList.filter(t =>
        t.startSeq > undo.seq &&
        t.turnId !== undoneTurn.turnId &&
        t.status === 'completed' &&
        !t.truncated &&
        !t.hadAuditPause &&
        !undoneTurnIds.has(t.turnId),
      ).slice(0, 3);
      let followUp = null;
      let lineage = null;
      for (const cand of candidates) {
        const match = matchUndoRetryLineage(undoneTurn, cand, undo);
        if (match.matched) {
          followUp = cand;
          lineage = match;
          break;
        }
      }
      if (!followUp || !lineage) continue;
      pairs.push({
        schema: preferencePairSchemaVersion,
        source: 'user_undo',
        conditioning: 'undo_retry',
        sameDecisionContext: false,
        dpoEligible: true,
        sessionId,
        appVersion,
        sanitizationVersion,
        model,
        environment,
        prompt: undoneTurn.userPrompt,
        contextMessages: undoneTurn.contextMessages,
        critique: followUp.userPrompt,
        lineage: {
          reason: lineage.reason,
          sharedFiles: lineage.sharedFiles,
          confidence: lineage.confidence,
        },
        rejected: {
          turnId: undoneTurn.turnId,
          reply: undoneTurn.finalReply,
          rounds: serializeRounds(undoneTurn.rounds),
          fileChanges: undoneTurn.fileChanges,
          ...(undoneTurn.netPatch ? { netPatch: undoneTurn.netPatch } : {}),
        },
        chosen: {
          turnId: followUp.turnId,
          reply: followUp.finalReply,
          rounds: serializeRounds(followUp.rounds),
          fileChanges: followUp.fileChanges,
          ...(followUp.netPatch ? { netPatch: followUp.netPatch } : {}),
        },
      });
    }

    turns.clear();
    callIdMap.clear();
    reviews.length = 0;
    undos.length = 0;
    undoneTurnIds.clear();
    backgroundExits.length = 0;
    preTurnHistoryCheckpoint = null;
    lastCompletedRoundHistoryCheckpoint = null;
    expectedRoundCallCount = 0;
    expectedRoundCallIds = null;
    activeTurnId = null;
    activeTurnStartIdx = -1;
    activeTurnPrompt = null;
    segmentHadAuditPause = false;
    segmentMissingResumedContext = false;
  }

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    eventSeq++;
    const { type, data = {}, ts } = event;
    if (type === 'session.start') {
      emitPairsForSegment();
      sessionId = event.sessionId || sessionId;
      appVersion = data.appVersion || appVersion;
      sanitizationVersion = data.sanitizationVersion ?? sanitizationVersion;
      model = data.model || model;
      environment = data.environment || environment;
      systemInstruction = data.systemInstruction || systemInstruction;
      historyMessages = [];
      if (systemInstruction) historyMessages.push({ role: 'system', content: systemInstruction });
      if (data.resumedFrom?.pausedContentOmitted || data.pausedContentOmitted) {
        segmentHadAuditPause = true;
      }
      if (Array.isArray(data.restoredContents) && data.restoredContents.length) {
        historyMessages.push(...convertGeminiContentsToTrainingMessages(data.restoredContents, 'resumed'));
      } else if (data.resumedFrom) {
        segmentMissingResumedContext = true;
      }
      continue;
    }
    if (type === 'session.reset' || type === 'session.resumed') {
      emitPairsForSegment();
      historyMessages = [];
      if (systemInstruction) historyMessages.push({ role: 'system', content: systemInstruction });
      if (type === 'session.resumed') {
        if (data.resumedFrom?.pausedContentOmitted || data.pausedContentOmitted || data.hadPausedMessages) {
          segmentHadAuditPause = true;
        }
        if (Array.isArray(data.restoredContents) && data.restoredContents.length) {
          historyMessages.push(...convertGeminiContentsToTrainingMessages(data.restoredContents, 'resumed'));
        } else if (data.resumedFrom) {
          segmentMissingResumedContext = true;
        }
      }
      continue;
    }
    if (type === 'audit.paused') {
      segmentHadAuditPause = true;
      const targetTurnId = event.turnId != null ? event.turnId : activeTurnId;
      const curTurn = targetTurnId != null ? turns.get(targetTurnId) : null;
      if (curTurn) curTurn.hadAuditPause = true;
      continue;
    }
    if (type === 'context.compressed') {
      flushPendingPrefTools();
      const pausedOmitted = Boolean(data.pausedContentOmitted || data.hadPausedMessages);
      if (pausedOmitted) {
        segmentHadAuditPause = true;
        const curTurn = activeTurnId != null ? turns.get(activeTurnId) : null;
        if (curTurn) curTurn.hadAuditPause = true;
      }
      if (pausedOmitted || (typeof data.summary === 'string' && data.summary.trim())) {
        const nextHistory = [];
        if (systemInstruction) nextHistory.push({ role: 'system', content: systemInstruction });
        if (!pausedOmitted) {
          nextHistory.push({ role: 'user', content: 'Recall the summary of our earlier conversation.' });
          nextHistory.push({ role: 'assistant', content: data.summary.trim() });
        }
        if (Array.isArray(data.keptMessages) && data.keptMessages.length) {
          nextHistory.push(...convertGeminiContentsToTrainingMessages(data.keptMessages, 'kept'));
        } else if (data.mode === 'inline' && activeTurnStartIdx >= 0 && activeTurnStartIdx < historyMessages.length) {
          nextHistory.push(...historyMessages.slice(activeTurnStartIdx));
        }
        historyMessages = nextHistory;
        if (activeTurnStartIdx >= 0 && activeTurnPrompt !== null) {
          let found = -1;
          for (let k = historyMessages.length - 1; k >= 0; k--) {
            if (historyMessages[k].role === 'user' && historyMessages[k].content === activeTurnPrompt) {
              found = k;
              break;
            }
          }
          activeTurnStartIdx = found;
          const activeTurn = activeTurnId != null ? turns.get(activeTurnId) : null;
          if (activeTurn && activeTurn.rounds.length === 0) {
            activeTurn.contextMessages = historyMessages.map(m => ({ ...m }));
          }
        } else {
          activeTurnStartIdx = -1;
        }
      }
      continue;
    }
    if (type === 'context.pruned') {
      flushPendingPrefTools();
      if (Array.isArray(data.prunedItems) && data.prunedItems.length) {
        applyPrunedItemsToMessages(historyMessages, data.prunedItems);
        const activeTurn = activeTurnId != null ? turns.get(activeTurnId) : null;
        if (activeTurn && activeTurn.rounds.length === 0) {
          activeTurn.contextMessages = historyMessages.map(m => ({ ...m }));
        }
      }
      continue;
    }
    if (type === 'turn.start') {
      flushPendingPrefTools();
      preTurnHistoryCheckpoint = historyMessages.map(m => ({ ...m }));
      lastCompletedRoundHistoryCheckpoint = null;
      expectedRoundCallCount = 0;
      expectedRoundCallIds = null;
      const turnId = event.turnId ?? 0;
      activeTurnId = turnId;
      const promptText = userPartsToText(data.parts);
      const contextSnapshot = historyMessages.map(m => ({ ...m }));
      activeTurnStartIdx = historyMessages.length;
      activeTurnPrompt = promptText;
      historyMessages.push({ role: 'user', content: promptText });
      turns.set(turnId, {
        turnId,
        startSeq: eventSeq,
        ts: ts || null,
        userPrompt: promptText,
        contextMessages: [...contextSnapshot, { role: 'user', content: promptText }],
        rounds: [],
        roundsByNum: new Map(),
        fileChanges: [],
        netPatch: null,
        steers: [],
        clarifications: [],
        declinedCalls: [],
        approvedCalls: [],
        callsByKey: new Map(),
        callsById: new Map(),
        resultsByKey: new Map(),
        resultsById: new Map(),
        callIdKeyOwner: new Map(),
        duplicateCallIds: new Set(),
        finalReply: '',
        status: 'in_progress',
        truncated: false,
        hadAuditPause: segmentHadAuditPause,
      });
      continue;
    }
    const turnId = event.turnId ?? activeTurnId ?? null;
    const turn = turnId !== null ? turns.get(turnId) : null;

    if (type === 'model.response' && turn) {
      flushPendingPrefTools();
      const roundNum = event.round ?? turn.rounds.length + 1;
      const rawToolCalls = Array.isArray(data.toolCalls) ? data.toolCalls : [];
      expectedRoundCallCount = rawToolCalls.length;
      expectedRoundCallIds = rawToolCalls.length ? new Set() : null;
      const registerTurnCallId = (id, key) => {
        if (!id) return;
        const prev = turn.callIdKeyOwner.get(id);
        if (prev && prev !== key) {
          turn.duplicateCallIds.add(id);
        } else if (!prev) {
          turn.callIdKeyOwner.set(id, key);
        }
      };
      const normalizedToolCalls = rawToolCalls.map((call, idx) => {
        const id = call.id || `call_${turnId}_${roundNum}_${idx}`;
        const posKey = `${roundNum}:${idx}`;
        callIdMap.set(`${turnId}:${roundNum}:${idx}`, id);
        if (expectedRoundCallIds) expectedRoundCallIds.add(id);
        const callRecord = { tool: call.name, args: call.args && typeof call.args === 'object' ? { ...call.args } : {} };
        if (!turn.callsByKey.has(posKey)) turn.callsByKey.set(posKey, callRecord);
        registerTurnCallId(id, posKey);
        if (id && !turn.duplicateCallIds.has(id) && !turn.callsById.has(id)) {
          turn.callsById.set(id, callRecord);
        }
        return {
          id,
          type: 'function',
          function: {
            name: call.name,
            arguments: call.rawArgs !== undefined ? String(call.rawArgs) : JSON.stringify(call.args ?? {}),
          },
          ...(call.invalidArgsError ? { invalidArgsError: call.invalidArgsError } : {}),
          ...(call.rawTruncated ? { rawTruncated: true } : {}),
        };
      });
      if (data.truncated || rawToolCalls.some(c => c?.rawTruncated)) turn.truncated = true;
      const roundObj = {
        round: roundNum,
        text: typeof data.text === 'string' ? data.text : '',
        thoughts: typeof data.thoughts === 'string' ? data.thoughts : '',
        toolCalls: normalizedToolCalls,
        toolResults: [],
      };
      turn.rounds.push(roundObj);
      turn.roundsByNum.set(roundNum, roundObj);
      if (roundObj.text.trim()) turn.finalReply = roundObj.text.trim();
      historyMessages.push({
        role: 'assistant',
        content: roundObj.text,
        ...(roundObj.thoughts ? { reasoning: roundObj.thoughts } : {}),
        ...(normalizedToolCalls.length ? { tool_calls: normalizedToolCalls } : {}),
      });
      continue;
    }
    if (type === 'tool.call' && turn) {
      const roundNum = event.round ?? 0;
      const callIndex = event.callIndex ?? 0;
      const posKey = `${roundNum}:${callIndex}`;
      const callId = data.callId || callIdMap.get(`${turnId}:${roundNum}:${callIndex}`) || null;
      const callRecord = { tool: data.tool || null, args: data.args && typeof data.args === 'object' ? { ...data.args } : {} };
      turn.callsByKey.set(posKey, callRecord);
      if (callId) {
        const prev = turn.callIdKeyOwner.get(callId);
        if (prev && prev !== posKey) turn.duplicateCallIds.add(callId);
        else if (!prev) turn.callIdKeyOwner.set(callId, posKey);
        if (!turn.duplicateCallIds.has(callId)) turn.callsById.set(callId, callRecord);
      }
      continue;
    }
    if (type === 'background.exit') {
      backgroundExits.push({
        seq: eventSeq,
        jobId: data.jobId || null,
        originCallId: data.originCallId || null,
        status: data.status || null,
        exitCode: data.exitCode ?? null,
      });
      continue;
    }
    if (type === 'tool.result' && turn) {
      if (data.pausedContentOmitted) {
        turn.hadAuditPause = true;
        segmentHadAuditPause = true;
      }
      const roundNum = event.round ?? 0;
      const callIndex = event.callIndex ?? 0;
      const posKey = `${roundNum}:${callIndex}`;
      const roundKey = `${turnId}:${roundNum}`;
      if (pendingRoundKey !== null && pendingRoundKey !== roundKey) {
        flushPendingPrefTools();
      }
      pendingRoundKey = roundKey;
      const callId = data.callId || callIdMap.get(`${turnId}:${roundNum}:${callIndex}`) || `call_${turnId}_${roundNum}_${callIndex}`;
      const editChange = data.change ?? data.result?.change ?? null;
      const resultSummary = {
        seq: eventSeq,
        callId,
        jobId: data.jobId || null,
        status: data.status || null,
        exitCode: data.exitCode,
        background: Boolean(data.background),
        backgroundJobs: Array.isArray(data.backgroundJobs) ? data.backgroundJobs : null,
        noOp: Boolean(editChange === 'unchanged' || data.changed === false || data.result?.changed === false),
      };
      if (data.tool === 'ask_user' && data.status === 'ok' && data.result?.answer) {
        turn.clarifications.push({
          seq: eventSeq,
          round: roundNum,
          question: data.question || data.result?.question || '',
          answer: String(data.result.answer),
          source: data.source || data.result?.source || 'user',
        });
      }
      turn.resultsByKey.set(posKey, resultSummary);
      if (callId) {
        const prev = turn.callIdKeyOwner.get(callId);
        if (prev && prev !== posKey) turn.duplicateCallIds.add(callId);
        else if (!prev) turn.callIdKeyOwner.set(callId, posKey);
        if (!turn.duplicateCallIds.has(callId)) turn.resultsById.set(callId, resultSummary);
      }
      const parsedResult = toTrainingToolResult(data);
      const msg = {
        role: 'tool',
        tool_call_id: callId,
        name: data.tool || 'unknown',
        content: JSON.stringify(parsedResult),
      };
      pendingRoundTools.push({
        callIndex,
        seq: eventSeq,
        msg,
        roundObj: turn.roundsByNum.get(roundNum) || turn.rounds.at(-1) || null,
        status: data.status || null,
        parsedResult,
      });
      continue;
    }
    if (type === 'file.changes' && turn) {
      turn.fileChanges.push({
        tool: data.tool || 'shell',
        files: Array.isArray(data.files) ? data.files : [],
      });
      continue;
    }
    if (type === 'turn.patch' && turn) {
      if (data.pausedContentOmitted || (Number(data.pausedFilesOmitted) || 0) > 0) {
        turn.hadAuditPause = true;
        segmentHadAuditPause = true;
      }
      turn.netPatch = data;
      continue;
    }
    if (type === 'tool.approval' && turn) {
      // Only treat genuine interactive human decisions as preference signals (not auto_approved or skipped_non_interactive).
      const roundNum = event.round ?? null;
      const callIndex = event.callIndex ?? 0;
      const resolvedCallId = data.callId || (roundNum !== null ? callIdMap.get(`${turnId}:${roundNum}:${callIndex}`) : null) || null;
      if (data.decision === 'declined') {
        turn.declinedCalls.push({
          seq: eventSeq,
          round: roundNum,
          callIndex,
          callId: resolvedCallId,
          tool: data.tool || null,
          command: data.command ?? null,
          path: data.path ?? null,
        });
      } else if (data.decision === 'approved' || data.decision === 'approved_always') {
        turn.approvedCalls.push({
          seq: eventSeq,
          round: roundNum,
          callIndex,
          callId: resolvedCallId,
          tool: data.tool || null,
          command: data.command ?? null,
          path: data.path ?? null,
          decision: data.decision,
        });
      }
      continue;
    }
    if (type === 'turn.steer' && turn) {
      flushPendingPrefTools();
      if (data.pausedContentOmitted || (Number(data.pausedNotesOmitted) || 0) > 0) {
        turn.hadAuditPause = true;
        segmentHadAuditPause = true;
      }
      const notes = Array.isArray(data.notes) ? data.notes.map(String).filter(Boolean) : [];
      if (notes.length) {
        const atCompletedEnd = Boolean(lastCompletedRoundHistoryCheckpoint && lastCompletedRoundHistoryCheckpoint.length === historyMessages.length);
        historyMessages.push({
          role: 'user',
          content: notes.map(n => `[Mid-turn user steering]: ${n}`).join('\n'),
          steered: true,
        });
        turn.steers.push({
          afterRound: event.round ?? turn.rounds.length,
          notes,
          postSteerContextMessages: historyMessages.map(m => ({ ...m })),
        });
        if (atCompletedEnd) {
          lastCompletedRoundHistoryCheckpoint = historyMessages.map(m => ({ ...m }));
        }
      }
      continue;
    }
    if (type === 'turn.undo') {
      flushPendingPrefTools();
      const undoneTurnId = data.undoneTurnId ?? event.turnId ?? null;
      if (undoneTurnId != null) undoneTurnIds.add(undoneTurnId);
      const files = Array.isArray(data.files) ? data.files : [];
      undos.push({
        seq: eventSeq,
        undoneTurnId,
        files,
        ts: ts || null,
      });
      if (data.contextNote) {
        historyMessages.push({ role: 'user', content: data.contextNote.user });
        historyMessages.push({ role: 'assistant', content: data.contextNote.assistant });
      } else if (files.length) {
        const summary = files.map(f => `${f.action || 'reverted'} ${f.path}`).join(', ');
        historyMessages.push({ role: 'user', content: `[User ran /undo and reverted my previous turn's file edits: ${summary}.]` });
        historyMessages.push({ role: 'assistant', content: 'Understood — those file edits were reverted on disk.' });
      }
      continue;
    }
    if (type === 'turn.end' && turn) {
      flushPendingPrefTools();
      turn.status = data.status || 'completed';
      if (typeof data.finalReply === 'string' && data.finalReply.trim()) turn.finalReply = data.finalReply.trim();
      if (turn.status === 'cancelled' || turn.status === 'error') {
        if (data.preservedProgress && lastCompletedRoundHistoryCheckpoint) {
          historyMessages = lastCompletedRoundHistoryCheckpoint.map(m => ({ ...m }));
          const note = data.rollbackNote ||
            (turn.status === 'cancelled'
              ? '[Previous turn was cancelled after completing the tool steps above.]'
              : `[Previous turn stopped after an error (${data.error || 'error'}) following the tool steps above.]`);
          historyMessages.push({ role: 'assistant', content: note });
        } else if (data.preservedProgress && activeTurnPrompt && (data.rollbackNote || Number(data.filesChanged) > 0)) {
          if (preTurnHistoryCheckpoint !== null) {
            historyMessages = preTurnHistoryCheckpoint.map(m => ({ ...m }));
          } else if (activeTurnStartIdx >= 0) {
            historyMessages = historyMessages.slice(0, activeTurnStartIdx);
          }
          const note = data.rollbackNote ||
            (turn.status === 'cancelled'
              ? '[Previous turn was cancelled after modifying files on disk.]'
              : '[Previous turn stopped after modifying files on disk.]');
          historyMessages.push({ role: 'user', content: activeTurnPrompt });
          historyMessages.push({ role: 'assistant', content: note });
        } else if (preTurnHistoryCheckpoint !== null) {
          historyMessages = preTurnHistoryCheckpoint.map(m => ({ ...m }));
        } else if (activeTurnStartIdx >= 0) {
          historyMessages = historyMessages.slice(0, activeTurnStartIdx);
        }
      }
      preTurnHistoryCheckpoint = null;
      lastCompletedRoundHistoryCheckpoint = null;
      expectedRoundCallCount = 0;
      expectedRoundCallIds = null;
      activeTurnId = null;
      activeTurnStartIdx = -1;
      activeTurnPrompt = null;
      continue;
    }
    if (type === 'review.result') {
      reviews.push({
        seq: eventSeq,
        reviewId: data.reviewId ?? null,
        ts: ts || null,
        turnIds: Array.isArray(data.turnIds) ? data.turnIds : [],
        backend: data.backend || null,
        model: data.model || null,
        verdict: data.verdict || null,
        text: data.text || '',
      });
    }
  }
  emitPairsForSegment();
  if (strictDpo) {
    return pairs.filter(p => p.dpoEligible !== false && p.lineage?.confidence !== 'low');
  }
  return pairs;
}

export function buildPreferencePairs(events, options = {}) {
  const buckets = partitionEventsBySession(events);
  const all = [];
  for (const bucket of buckets) {
    all.push(...buildPreferencePairsForSession(bucket.events, options));
  }
  return all;
}

async function resolveCanonicalPath(targetPath) {
  const abs = resolve(targetPath);
  try {
    return await realpath(abs);
  } catch {
    const parent = dirname(abs);
    const parentReal = await realpath(parent).catch(() => parent);
    return join(parentReal, basename(abs));
  }
}

async function pathsReferToSameFile(pathA, pathB) {
  const absA = resolve(pathA);
  const absB = resolve(pathB);
  if (absA === absB) return true;
  const [realA, realB] = await Promise.all([resolveCanonicalPath(absA), resolveCanonicalPath(absB)]);
  if (realA === realB) return true;
  const [stA, stB] = await Promise.all([stat(absA).catch(() => null), stat(absB).catch(() => null)]);
  if (stA && stB && stA.dev === stB.dev && stA.ino === stB.ino) return true;
  return false;
}

export async function exportAuditFile(inputPath, {
  format = 'trajectories',
  outputPath = null,
  onlyCompleted = false,
  minTurns = 0,
  label = '',
  verdict = '',
  verifiedOnly = false,
  goldOnly = false,
  contextMode = 'full',
  minVersion = '',
  allowMultimodal = false,
  includeSteerConditioned = undefined,
  strictDpo = false,
} = {}) {
  const minVerRaw = String(minVersion || '').trim();
  const minVerParsed = minVerRaw ? parseSemver(minVerRaw) : null;
  if (minVerRaw && !minVerParsed) {
    throw Error(`Invalid --min-version "${minVerRaw}". Expected semver like 0.1.21.`);
  }
  const normalizedFormat = String(format || 'trajectories').trim().toLowerCase();
  const allowedFormats = new Set(['trajectories', 'shell', 'edit-steps', 'preference']);
  if (!allowedFormats.has(normalizedFormat)) {
    throw Error('Invalid export format. Use "trajectories", "shell", "edit-steps", or "preference".');
  }
  const normalizedContextMode = normalizeContextMode(contextMode, '--context-mode');
  if (normalizedFormat !== 'trajectories' && normalizedContextMode !== 'full') {
    throw Error(`Unsupported option --context-mode ${normalizedContextMode} for --format ${normalizedFormat}. Only --format trajectories supports --context-mode exact.`);
  }

  const resolvedInput = resolve(inputPath);
  const info = await stat(resolvedInput);
  const candidateFiles = [];

  if (info.isFile()) {
    candidateFiles.push(resolvedInput);
  } else if (info.isDirectory()) {
    const entries = await readdir(resolvedInput, { withFileTypes: true });
    const names = entries
      .filter(e => e.isFile() && /\.(?:jsonl|ndjson)$/i.test(e.name))
      .map(e => e.name)
      .sort();
    for (const name of names) {
      candidateFiles.push(join(resolvedInput, name));
    }
  } else {
    throw Error('Audit input must be a JSONL file or directory.');
  }

  let resolvedOutput = null;
  if (outputPath) {
    resolvedOutput = resolve(outputPath);
    if (await pathsReferToSameFile(resolvedOutput, resolvedInput)) {
      throw Error('Refusing to overwrite the audit input path with an export file. Choose a separate output path.');
    }
    if (info.isFile() && await pathsReferToSameFile(resolvedOutput, candidateFiles[0])) {
      throw Error(`Refusing to overwrite input audit log "${candidateFiles[0]}" with an export file. Choose a separate output path.`);
    }
  }

  const inputFiles = [];
  const skippedFiles = [];
  const rawRecords = [];
  let tornLines = 0;
  for (const file of candidateFiles) {
    const matchesOutput = resolvedOutput ? await pathsReferToSameFile(resolvedOutput, file) : false;
    let raw;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      if (matchesOutput) {
        throw Error(`Refusing to overwrite unreadable input candidate "${file}" with an export file. Choose a separate output path.`);
      }
      if (info.isDirectory()) {
        skippedFiles.push({ file, error: error?.message || String(error) });
        continue;
      }
      throw error;
    }
    let events;
    let fileTornLines = 0;
    try {
      const nonEmptyLines = raw.split(/\r?\n/).filter(l => l.trim()).length;
      events = parseAuditJsonl(raw, { tolerant: info.isDirectory() });
      if (info.isDirectory() && events.length < nonEmptyLines) {
        fileTornLines = nonEmptyLines - events.length;
        tornLines += fileTornLines;
      }
    } catch (error) {
      if (matchesOutput) {
        throw Error(`Refusing to overwrite input file "${file}" with an export file. Choose a separate output path.`);
      }
      if (info.isDirectory()) {
        skippedFiles.push({ file, error: error?.message || String(error) });
        continue;
      }
      throw error;
    }
    if (!events.length) {
      if (matchesOutput && raw.trim().length > 0) {
        throw Error(`Refusing to overwrite non-empty input file "${file}" with an export file. Choose a separate output path.`);
      }
      continue;
    }
    // Skip already-exported training files when scanning an audit directory (only positively identified training exports may be overwritten).
    const firstSchema = String(events[0]?.schema || '');
    if (info.isDirectory() && !firstSchema.startsWith('neon.audit.')) {
      if (matchesOutput && !firstSchema.startsWith('neon.training.')) {
        throw Error(`Refusing to overwrite unrecognized file "${file}" with an export file. Choose a separate output path.`);
      }
      continue;
    }
    if (matchesOutput) {
      throw Error(`Refusing to overwrite input audit log "${file}" with an export file. Choose a separate output path.`);
    }
    inputFiles.push(file);
    let built;
    if (normalizedFormat === 'shell') built = buildShellSteps(events);
    else if (normalizedFormat === 'edit-steps') built = buildEditSteps(events);
    else if (normalizedFormat === 'preference') built = buildPreferencePairs(events, { includeSteerConditioned, strictDpo });
    else built = buildTrajectories(events, { contextMode, tornLines: fileTornLines });
    rawRecords.push(...built);
  }

  const filterLabel = String(label || '').trim().toLowerCase();
  const filterVerdict = String(verdict || '').trim().toLowerCase();
  const minTurnsNum = Number.isFinite(Number(minTurns)) ? Math.max(0, Number(minTurns)) : 0;

  if (normalizedFormat !== 'trajectories') {
    const unsupported = [];
    if (goldOnly) unsupported.push('--gold-only');
    if (verifiedOnly) unsupported.push('--verified-only');
    if (filterVerdict) unsupported.push('--verdict');
    if (minTurnsNum > 0) unsupported.push('--min-turns');
    if (normalizedFormat === 'preference') {
      if (onlyCompleted) unsupported.push('--only-completed');
      if (filterLabel) unsupported.push('--label');
    } else if (strictDpo) {
      unsupported.push('--strict-dpo');
    }
    if (unsupported.length) {
      throw Error(`Unsupported filter(s) for --format ${normalizedFormat}: ${unsupported.join(', ')}.`);
    }
  } else if (strictDpo) {
    throw Error(`Unsupported filter(s) for --format ${normalizedFormat}: --strict-dpo.`);
  }

  const records = rawRecords.filter(rec => {
    if (minVerParsed) {
      if (!rec.appVersion) return false;
      const cmp = compareSemver(rec.appVersion, minVerParsed);
      if (!Number.isFinite(cmp) || cmp < 0) return false;
    }
    if (normalizedFormat === 'trajectories') {
      const sig = rec.signals || {};
      const multimodalBlocked = !allowMultimodal && (sig.hasMultimodalInput || sig.hasMultimodalObservation);
      const structurallyClean = sig.structurallyValid !== false &&
        sig.hasRetainedSupervision !== false &&
        !sig.hadAuditPause &&
        !sig.missingResumedContext &&
        !sig.hadTruncation &&
        !sig.hadLoopGuard &&
        !sig.hadSubagentTruncation &&
        !sig.hadSubagentIncomplete &&
        !sig.hasTruncatedAuditObservation &&
        !sig.hasTruncatedShellOutput &&
        !sig.hasMissingOrTruncatedDiff &&
        !sig.hasFailedBackgroundJob &&
        !sig.hasUnverifiedBackgroundJob &&
        !multimodalBlocked;
      const completedClean = rec.stats.completedTurns > 0 &&
        rec.stats.failedTurns === 0 &&
        rec.stats.cancelledTurns === 0 &&
        (rec.stats.maxRoundsTurns || 0) === 0 &&
        (rec.stats.incompleteTurns || 0) === 0 &&
        !sig.hadIncompleteTurn &&
        !sig.hadCancel;
      if (onlyCompleted && (!completedClean || !structurallyClean || sig.hasOnlyNoOpEdits)) {
        return false;
      }
      if (minTurnsNum > 0 && rec.stats.turns < minTurnsNum) return false;
      if (filterLabel && !rec.annotations?.some(a => String(a.label || '').toLowerCase() === filterLabel)) return false;
      if (filterVerdict && String(sig.finalReviewVerdict || '').toLowerCase() !== filterVerdict) return false;
      if (verifiedOnly && (!sig.verifiedAfterLastEdit || sig.hasOnlyNoOpEdits || sig.hadUndo || !completedClean || !structurallyClean)) return false;
      if (goldOnly && sig.tier !== 'gold') return false;
      return true;
    }
    if (normalizedFormat === 'shell' || normalizedFormat === 'edit-steps') {
      if (onlyCompleted) {
        if (!rec.succeeded) return false;
        if (rec.turnStatus && rec.turnStatus !== 'completed') return false;
        if (rec.sessionHasSequenceGap) return false;
        if (!allowMultimodal && rec.sessionHasMultimodal) return false;
        const fc = rec.fileChanges;
        if (fc && (
          fc.diffTruncated ||
          fc.truncatedFiles ||
          fc.summary?.truncatedFiles ||
          (Array.isArray(fc.files) && fc.files.some(f => f && (f.diffTruncated || f.diff === null || f.tooLarge || f.incompleteSnapshot)))
        )) {
          return false;
        }
        if (normalizedFormat === 'shell') {
          if (rec.stdoutTruncated || rec.stderrTruncated) return false;
          if (rec.snapshotStatus && rec.snapshotStatus !== 'ok' && rec.snapshotStatus !== 'skipped') return false;
        }
        if (normalizedFormat === 'edit-steps' && rec.noOp) return false;
      }
      if (filterLabel && !rec.annotations?.some(a => String(a.label || '').toLowerCase() === filterLabel)) return false;
      return true;
    }
    return true;
  });

  const summary = {
    inputFiles: inputFiles.length,
    rawCount: rawRecords.length,
    count: records.length,
    filteredOut: rawRecords.length - records.length,
    ...(skippedFiles.length ? { skippedFiles } : {}),
    ...(tornLines > 0 ? { tornLines } : {}),
    ...(normalizedFormat === 'trajectories' ? {
      goldCount: records.filter(r => r.signals?.tier === 'gold').length,
      verifiedCount: records.filter(r => r.signals?.verifiedAfterLastEdit).length,
      lgtmCount: records.filter(r => r.signals?.finalReviewVerdict === 'lgtm').length,
    } : {}),
    ...(normalizedFormat === 'preference' ? {
      dpoEligibleCount: records.filter(r => r.dpoEligible !== false).length,
      steerConditionedCount: records.filter(r => r.source === 'human_steer').length,
    } : {}),
  };

  const jsonl = records.map(r => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
  if (resolvedOutput) {
    await mkdir(dirname(resolvedOutput), { recursive: true, mode: 0o700 });
    await writeFile(resolvedOutput, jsonl, { encoding: 'utf8', mode: 0o600 });
    return { format: normalizedFormat, records, count: records.length, outputPath: resolvedOutput, inputFiles, tornLines, skippedFiles, summary };
  }
  return { format: normalizedFormat, records, count: records.length, jsonl, inputFiles, tornLines, skippedFiles, summary };
}

export function defaultExportPath(auditFilePath, format = 'trajectories') {
  const dir = dirname(auditFilePath);
  const ext = extname(auditFilePath);
  const base = basename(auditFilePath, ext);
  return join(dir, `${base}.${format}.jsonl`);
}

export function formatRelativeTime(isoOrMs, nowMs = Date.now()) {
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
  if (!Number.isFinite(ts)) return 'unknown';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 30 * 86400) return `${Math.floor(diffSec / 86400)}d ago`;
  return new Date(ts).toISOString().slice(0, 10);
}

function isAuditLogFilename(name) {
  return /\.(?:jsonl|ndjson)$/i.test(name) && !/\.(?:trajectories|shell|edit-steps|preference)\.jsonl$/i.test(name);
}

function parseActivityTimestampMs(isoTs, fallbackMs = 0) {
  if (typeof isoTs === 'string' && isoTs.trim()) {
    const parsed = Date.parse(isoTs);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.isFinite(fallbackMs) ? fallbackMs : 0;
}

function compareAuditSessionRecency(a, b) {
  const aAct = parseActivityTimestampMs(a.updatedAt, a.mtimeMs);
  const bAct = parseActivityTimestampMs(b.updatedAt, b.mtimeMs);
  if (bAct !== aAct) return bAct - aAct;
  const aMtime = Number.isFinite(a.mtimeMs) ? a.mtimeMs : 0;
  const bMtime = Number.isFinite(b.mtimeMs) ? b.mtimeMs : 0;
  if (bMtime !== aMtime) return bMtime - aMtime;
  const aName = basename(a.filePath || '');
  const bName = basename(b.filePath || '');
  const aIso = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}Z_/.test(aName);
  const bIso = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}Z_/.test(bName);
  if (aIso && bIso && aName !== bName) return bName.localeCompare(aName);
  if (aName !== bName) return bName.localeCompare(aName);
  return (b._bucketIndex ?? 0) - (a._bucketIndex ?? 0);
}

async function collectAuditCandidateFiles({ defaultDir = defaultAuditDir(), auditDirs = null, excludeFile = null } = {}) {
  const rawDirs = Array.isArray(auditDirs) && auditDirs.length ? auditDirs : [defaultDir];
  const uniqueDirs = [...new Set(rawDirs.map(expandHomePath).filter(Boolean).map(d => resolve(d)))];
  const expandedExclude = expandHomePath(excludeFile);
  const excludedReal = expandedExclude ? await realpath(expandedExclude).catch(() => resolve(expandedExclude)) : null;
  const seenFiles = new Set();
  const files = [];

  for (const dir of uniqueDirs) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !isAuditLogFilename(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      const real = await realpath(fullPath).catch(() => resolve(fullPath));
      if (excludedReal && real === excludedReal) continue;
      if (seenFiles.has(real)) continue;
      seenFiles.add(real);
      const info = await stat(fullPath).catch(() => null);
      files.push({
        filePath: fullPath,
        name: entry.name,
        mtimeMs: info?.mtimeMs ?? 0,
      });
    }
  }

  // Sort by actual last modification time descending; use timestamped filename only as a tie-breaker.
  files.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    const aIso = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}Z_/.test(a.name);
    const bIso = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}Z_/.test(b.name);
    if (aIso && bIso && a.name !== b.name) return b.name.localeCompare(a.name);
    return b.name.localeCompare(a.name);
  });
  return files;
}

function extractUserPartsPreview(parts, fallbackLabel = '') {
  const userParts = Array.isArray(parts) ? parts : [];
  const text = userParts
    .map(p => (typeof p?.text === 'string' ? p.text : p?.inlineData ? `[attachment: ${p.inlineData.mimeType || 'media'}]` : ''))
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text || String(fallbackLabel || '').replace(/\s+/g, ' ').trim();
}

function findCommittedSummary(activeEvents) {
  // Determine which inline context.compressed events belong to a rolled-back turn or rolled-back round:
  // An inline compression inside an open turn is ONLY committed if:
  //  - the turn completes (`completed` or `max_rounds`), OR
  //  - the turn ends with `preservedProgress: true` AND at least one strictly valid complete tool round finished AFTER the compression.
  const rolledBackInlineIndices = new Set();
  let openTurnId = null;
  let openTurnPendingInline = [];
  let openRoundKey = null;
  let openRoundExpectedIds = null;
  let openRoundExpectedNames = null;
  let openRoundIndexToId = null;
  let openRoundSeenIds = null;
  let openRoundHadError = false;

  const finalizeOpenRound = () => {
    if (openRoundExpectedIds && openRoundExpectedIds.size > 0 && !openRoundHadError) {
      let complete = true;
      for (const [id, expected] of openRoundExpectedIds.entries()) {
        if ((openRoundSeenIds?.get(id) || 0) !== expected) {
          complete = false;
          break;
        }
      }
      if (complete) {
        openTurnPendingInline = [];
      }
    }
    openRoundKey = null;
    openRoundExpectedIds = null;
    openRoundExpectedNames = null;
    openRoundIndexToId = null;
    openRoundSeenIds = null;
    openRoundHadError = false;
  };

  for (let i = 0; i < activeEvents.length; i++) {
    const ev = activeEvents[i];
    if (!ev || typeof ev !== 'object') continue;
    const t = ev.type;
    if (t === 'turn.start') {
      finalizeOpenRound();
      for (const idx of openTurnPendingInline) rolledBackInlineIndices.add(idx);
      openTurnId = ev.turnId ?? null;
      openTurnPendingInline = [];
    } else if (t === 'context.compressed' && ev.data?.mode === 'inline' && openTurnId !== null) {
      finalizeOpenRound();
      openTurnPendingInline.push(i);
    } else if (t === 'model.response' && openTurnId !== null && (ev.turnId == null || ev.turnId === openTurnId)) {
      finalizeOpenRound();
      const calls = Array.isArray(ev.data?.toolCalls) ? ev.data.toolCalls : [];
      if (calls.length > 0) {
        const round = ev.round ?? 0;
        openRoundKey = `${openTurnId}:${round}`;
        openRoundExpectedIds = new Map();
        openRoundExpectedNames = new Map();
        openRoundIndexToId = new Map();
        openRoundSeenIds = new Map();
        openRoundHadError = false;
        calls.forEach((c, idx) => {
          const id = c?.id || `call_${openTurnId}_${round}_${idx}`;
          const cName = typeof c?.name === 'string' ? c.name.trim() : '';
          openRoundIndexToId.set(idx, id);
          if (openRoundExpectedIds.has(id) || !cName) openRoundHadError = true;
          openRoundExpectedIds.set(id, (openRoundExpectedIds.get(id) || 0) + 1);
          if (cName) openRoundExpectedNames.set(id, cName);
        });
      }
    } else if (t === 'tool.result' && openTurnId !== null && openRoundExpectedIds) {
      if (ev.data?.status === 'cancelled') openRoundHadError = true;
      const round = ev.round ?? 0;
      const callIndex = ev.callIndex ?? 0;
      const rKey = `${ev.turnId ?? openTurnId}:${round}`;
      const id = ev.data?.callId || (rKey === openRoundKey ? openRoundIndexToId?.get(callIndex) : null) || `call_${openTurnId}_${round}_${callIndex}`;
      if (rKey !== openRoundKey || !openRoundExpectedIds.has(id)) {
        openRoundHadError = true;
      } else {
        const expectedName = openRoundExpectedNames?.get(id);
        if (expectedName && ev.data?.tool !== expectedName) {
          openRoundHadError = true;
        } else {
          const seen = openRoundSeenIds.get(id) || 0;
          if (seen >= openRoundExpectedIds.get(id)) {
            openRoundHadError = true;
          } else {
            openRoundSeenIds.set(id, seen + 1);
          }
        }
      }
    } else if (t === 'turn.end' && openTurnId !== null && (ev.turnId == null || ev.turnId === openTurnId)) {
      finalizeOpenRound();
      const status = ev.data?.status || 'completed';
      if ((status === 'cancelled' || status === 'error') && !ev.data?.preservedProgress) {
        for (let k = i - 1; k >= 0; k--) {
          const prev = activeEvents[k];
          if (prev?.type === 'turn.start' && (prev.turnId == null || prev.turnId === openTurnId)) break;
          if (prev?.type === 'context.compressed' && prev.data?.mode === 'inline') {
            rolledBackInlineIndices.add(k);
          }
        }
      } else if ((status === 'cancelled' || status === 'error') && ev.data?.preservedProgress) {
        for (const idx of openTurnPendingInline) rolledBackInlineIndices.add(idx);
      }
      openTurnId = null;
      openTurnPendingInline = [];
    }
  }
  finalizeOpenRound();
  for (const idx of openTurnPendingInline) rolledBackInlineIndices.add(idx);

  for (let i = activeEvents.length - 1; i >= 0; i--) {
    if (activeEvents[i]?.type === 'context.compressed') {
      if (rolledBackInlineIndices.has(i)) continue;
      const evData = activeEvents[i]?.data || {};
      if (evData.pausedContentOmitted || evData.hadPausedMessages) {
        return { summaryIdx: i, summaryText: '', summaryPausedOmitted: true };
      }
      if (typeof evData.summary === 'string' && evData.summary.trim()) {
        return { summaryIdx: i, summaryText: evData.summary.trim(), summaryPausedOmitted: false };
      }
    }
  }
  return { summaryIdx: -1, summaryText: '', summaryPausedOmitted: false };
}

function isResumableAuditSummary(summary) {
  if (!summary) return false;
  if (summary.turns > 0 || summary.hadSummary || summary.hasSavedRestoredContents) return true;
  if (summary.resumedFrom?.filePath) {
    const parentTurns = summary.resumedFrom.turnsRestored;
    if (summary.resumedFrom.hadSummary) return true;
    if (parentTurns === undefined || parentTurns === null) return true;
    return Number(parentTurns) > 0;
  }
  return false;
}

function summarizeAuditEvents(events, filePath, mtimeMs = 0) {
  if (!events.length || !String(events[0]?.schema || '').startsWith('neon.audit.')) return null;
  const sessionStart = events.find(e => e.type === 'session.start');
  let startIdx = 0;
  let resumeAnchor = sessionStart || null;
  let resumedFrom = sessionStart?.data?.resumedFrom || null;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'session.reset' || events[i]?.type === 'session.resumed') {
      startIdx = i + 1;
      resumeAnchor = events[i]?.type === 'session.resumed' ? events[i] : null;
      resumedFrom = events[i]?.type === 'session.resumed' ? (events[i]?.data?.resumedFrom || null) : null;
      break;
    }
  }
  const activeEvents = events.slice(startIdx);
  const committedSummary = findCommittedSummary(activeEvents);
  const hadSummary = Boolean(committedSummary.summaryText && !committedSummary.summaryPausedOmitted);
  const hasSavedRestoredContents = Array.isArray(resumeAnchor?.data?.restoredContents) && resumeAnchor.data.restoredContents.length > 0;
  let planCount = 0;
  let activeTurnId = null;
  const turnMap = new Map();
  const turnOrder = [];

  for (const ev of activeEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const { type, data = {} } = ev;
    if (type === 'turn.start') {
      const turnId = ev.turnId ?? null;
      activeTurnId = turnId;
      if (turnId !== null) {
        const prompt = extractUserPartsPreview(data.parts, data.label);
        const entry = { prompt, hasOutcome: false, rolledBack: false, status: 'in_progress', preservedProgress: false };
        turnMap.set(turnId, entry);
        turnOrder.push(entry);
      }
      continue;
    }
    const turnId = ev.turnId ?? activeTurnId;
    if (type === 'plan.updated' && Array.isArray(data.steps)) {
      planCount = data.steps.length;
    } else if (turnId !== null) {
      const entry = turnMap.get(turnId);
      if (entry) {
        if (type === 'tool.result' && data.status !== 'cancelled') entry.hasOutcome = true;
        else if (type === 'file.changes' && Array.isArray(data.files) && data.files.length) {
          entry.hasOutcome = true;
          entry.hasFileSideEffects = true;
        } else if (type === 'turn.patch' && Array.isArray(data.files) && data.files.length) {
          entry.hasOutcome = true;
          entry.hasFileSideEffects = true;
        } else if (type === 'model.response' && typeof data.text === 'string' && data.text.trim()) entry.hasOutcome = true;
        else if (type === 'turn.end') {
          entry.status = data.status || 'completed';
          entry.preservedProgress = Boolean(data.preservedProgress || entry.hasFileSideEffects || (Number(data.filesChanged) > 0));
          if ((entry.status === 'cancelled' || entry.status === 'error') && !entry.preservedProgress) {
            entry.rolledBack = true;
            entry.hasOutcome = false;
          } else if ((typeof data.finalReply === 'string' && data.finalReply.trim()) || entry.status !== 'completed') {
            entry.hasOutcome = true;
          }
        }
      }
      if (type === 'turn.end') activeTurnId = null;
    }
  }

  const resumableTurns = turnOrder.filter(t => t.prompt && t.hasOutcome && !t.rolledBack);
  const firstPrompt = resumableTurns[0]?.prompt || turnOrder.find(t => t.prompt && !t.rolledBack)?.prompt || '';
  const lastPrompt = resumableTurns.at(-1)?.prompt || turnOrder.filter(t => t.prompt && !t.rolledBack).at(-1)?.prompt || '';
  const rawSessionId = sessionStart?.sessionId || events[0]?.sessionId || null;
  const sessionId = rawSessionId || basename(filePath, extname(filePath));
  const startedAt = sessionStart?.ts || events[0]?.ts || (mtimeMs ? new Date(mtimeMs).toISOString() : null);
  const updatedAt = events.at(-1)?.ts || startedAt;

  return {
    filePath,
    sessionId,
    rawSessionId,
    shortId: String(sessionId).slice(0, 8),
    appVersion: sessionStart?.data?.appVersion || null,
    sanitizationVersion: sessionStart?.data?.sanitizationVersion ?? null,
    startedAt,
    updatedAt,
    mtimeMs,
    workspace: sessionStart?.data?.environment?.workspace || null,
    model: sessionStart?.data?.model || null,
    provider: sessionStart?.data?.provider || null,
    turns: resumableTurns.length,
    hadSummary,
    hasSavedRestoredContents,
    resumedFrom,
    planCount,
    firstPrompt: firstPrompt.slice(0, 140),
    lastPrompt: lastPrompt.slice(0, 140),
  };
}

export async function listAuditSessions({
  defaultDir = defaultAuditDir(),
  auditDirs = null,
  workspace = null,
  excludeFile = null,
  limit = 10,
  includeEmpty = false,
} = {}) {
  const candidates = await collectAuditCandidateFiles({ defaultDir, auditDirs, excludeFile });
  const targetWorkspaceReal = workspace ? await realpath(workspace).catch(() => resolve(workspace)) : null;
  const maxItems = Math.max(1, Number(limit) || 10);
  const sessions = [];

  for (const candidate of candidates) {
    const raw = await readFile(candidate.filePath, 'utf8').catch(() => '');
    const allEvents = parseAuditJsonl(raw, { tolerant: true });
    const buckets = partitionEventsBySession(allEvents);
    for (let b = buckets.length - 1; b >= 0; b--) {
      const info = summarizeAuditEvents(buckets[b].events, candidate.filePath, candidate.mtimeMs);
      if (!info) continue;
      if (!includeEmpty && !isResumableAuditSummary(info)) continue;
      if (targetWorkspaceReal) {
        if (!info.workspace) continue;
        const loggedReal = await realpath(info.workspace).catch(() => resolve(info.workspace));
        if (loggedReal !== targetWorkspaceReal) continue;
      }
      sessions.push({ ...info, _bucketIndex: b });
    }
  }

  sessions.sort(compareAuditSessionRecency);
  return sessions.slice(0, maxItems).map(({ _bucketIndex, rawSessionId, hasSavedRestoredContents, mtimeMs, ...rest }) => rest);
}

export async function loadAuditSessionContext(target = 'latest', {
  defaultDir = defaultAuditDir(),
  auditDirs = null,
  workspace = null,
  excludeFile = null,
  sessionId: requestedSessionId = null,
  maxObservationChars = 12000,
  _visited = null,
  _depth = 0,
  _requireLegacyBucket = false,
} = {}) {
  let filePath = null;
  let selectedSessionId = requestedSessionId ? String(requestedSessionId).trim() : null;
  const rawTarget = String(target || 'latest').trim();
  const isLatest = !rawTarget || rawTarget.toLowerCase() === 'latest' || rawTarget.toLowerCase() === 'last';
  const targetWorkspaceReal = workspace ? await realpath(workspace).catch(() => resolve(workspace)) : null;

  if (isLatest) {
    const candidates = await collectAuditCandidateFiles({ defaultDir, auditDirs, excludeFile });
    if (!candidates.length) {
      const dirLabel = Array.isArray(auditDirs) && auditDirs.length ? auditDirs.join(', ') : resolve(expandHomePath(defaultDir) || defaultDir);
      throw Error(`No audit sessions found in ${dirLabel}.`);
    }
    const matchingWorkspace = [];
    const resumableAny = [];
    const validAny = [];

    for (const candidate of candidates) {
      const raw = await readFile(candidate.filePath, 'utf8').catch(() => '');
      const allEvents = parseAuditJsonl(raw, { tolerant: true });
      const buckets = partitionEventsBySession(allEvents);
      for (let b = buckets.length - 1; b >= 0; b--) {
        const summary = summarizeAuditEvents(buckets[b].events, candidate.filePath, candidate.mtimeMs);
        if (!summary) continue;
        const entry = {
          ...summary,
          bucketSessionId: buckets[b].sessionId || null,
          _bucketIndex: b,
        };
        const resumable = isResumableAuditSummary(summary);
        validAny.push(entry);
        if (resumable) resumableAny.push(entry);
        if (targetWorkspaceReal) {
          if (!summary.workspace) continue;
          const loggedReal = await realpath(summary.workspace).catch(() => resolve(summary.workspace));
          if (loggedReal === targetWorkspaceReal && resumable) {
            matchingWorkspace.push(entry);
          }
        }
      }
    }

    if (targetWorkspaceReal) {
      matchingWorkspace.sort(compareAuditSessionRecency);
      const chosen = matchingWorkspace[0] || null;
      if (!chosen) {
        throw Error(
          `No resumable audit sessions found for workspace ${workspace}. ` +
          'Run /resume all or pass an explicit session ID or audit file path to resume from another workspace.',
        );
      }
      filePath = chosen.filePath;
      if (!selectedSessionId && chosen.bucketSessionId) selectedSessionId = chosen.bucketSessionId;
    } else {
      resumableAny.sort(compareAuditSessionRecency);
      validAny.sort(compareAuditSessionRecency);
      const chosen = resumableAny[0] || validAny[0] || { filePath: candidates[0].filePath, bucketSessionId: null };
      filePath = chosen.filePath;
      if (!selectedSessionId && chosen.bucketSessionId) selectedSessionId = chosen.bucketSessionId;
    }
  } else {
    const resolved = resolve(expandHomePath(rawTarget));
    let info = null;
    try {
      info = await stat(resolved);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (info) {
      if (info.isDirectory()) {
        return loadAuditSessionContext('latest', { defaultDir: resolved, workspace, excludeFile, sessionId: selectedSessionId, _visited });
      }
      if (!info.isFile()) {
        throw Error('Resume target must be an audit JSONL file or directory.');
      }
      filePath = resolved;
    } else {
      // Try matching by session ID prefix or filename inside audit directories.
      const candidates = await collectAuditCandidateFiles({ defaultDir, auditDirs, excludeFile });
      const needle = rawTarget.toLowerCase();
      const matches = [];
      let exactMatched = false;
      for (const candidate of candidates) {
        if (exactMatched) break;
        const nameLower = candidate.name.toLowerCase();
        const raw = await readFile(candidate.filePath, 'utf8').catch(() => '');
        const allEvents = parseAuditJsonl(raw, { tolerant: true });
        const buckets = partitionEventsBySession(allEvents);
        for (let b = buckets.length - 1; b >= 0; b--) {
          const summary = summarizeAuditEvents(buckets[b].events, candidate.filePath, candidate.mtimeMs);
          if (!summary) continue;
          const idLower = String(summary.sessionId || '').toLowerCase();
          const matchObj = { ...summary, bucketSessionId: buckets[b].sessionId || null, _bucketIndex: b };
          if (idLower === needle || (nameLower === needle && buckets.length === 1)) {
            matches.length = 0;
            matches.push(matchObj);
            exactMatched = true;
            break;
          }
          if (idLower.startsWith(needle) || (nameLower.includes(needle) && b === buckets.length - 1)) {
            matches.push(matchObj);
          }
        }
      }
      if (matches.length === 1) {
        filePath = matches[0].filePath;
        if (matches[0].bucketSessionId) selectedSessionId = matches[0].bucketSessionId;
      } else if (matches.length > 1) {
        matches.sort(compareAuditSessionRecency);
        const preview = matches.slice(0, 4).map(m => m.shortId).join(', ');
        throw Error(`Ambiguous session "${rawTarget}" — matches ${preview}. Use a longer ID or list index.`);
      } else {
        throw Error(`No audit session matching "${rawTarget}" found.`);
      }
    }
  }

  const realFilePath = await realpath(filePath).catch(() => resolve(filePath));
  const raw = await readFile(filePath, 'utf8');
  let tornLines = 0;
  const allEvents = parseAuditJsonl(raw, { tolerant: true, onSkippedLine: () => { tornLines++; } });
  if (!allEvents.length) {
    throw Error(`Audit file ${filePath} is empty.`);
  }
  const sessionBuckets = partitionEventsBySession(allEvents);
  const visited = _visited instanceof Set ? _visited : new Set();
  const bucketVisitKey = (b, idx) => `${realFilePath}::${b?.sessionId || `#legacy_${idx}`}`;
  const fileFallbackId = basename(filePath, extname(filePath)).toLowerCase();
  let matchedBucket = null;
  let matchedBucketIndex = -1;
  if (_requireLegacyBucket) {
    matchedBucketIndex = sessionBuckets.findIndex((b, idx) => !b.sessionId && !visited.has(bucketVisitKey(b, idx)));
    matchedBucket = matchedBucketIndex >= 0 ? sessionBuckets[matchedBucketIndex] : null;
    if (!matchedBucket) {
      throw Error(`Legacy parent session not found in ${filePath}.`);
    }
  }
  if (!matchedBucket && selectedSessionId) {
    const exactId = selectedSessionId.toLowerCase();
    matchedBucketIndex = sessionBuckets.findIndex(b => b.sessionId && b.sessionId.toLowerCase() === exactId);
    if (matchedBucketIndex < 0) {
      matchedBucketIndex = sessionBuckets.findIndex(b => b.sessionId && b.sessionId.toLowerCase().startsWith(exactId));
    }
    if (matchedBucketIndex < 0 && sessionBuckets.length === 1 && !sessionBuckets[0].sessionId && exactId === fileFallbackId) {
      matchedBucketIndex = 0;
    }
    matchedBucket = matchedBucketIndex >= 0 ? sessionBuckets[matchedBucketIndex] : null;
    if (!matchedBucket) {
      throw Error(`Audit session "${selectedSessionId}" not found in ${filePath}.`);
    }
  }
  if (!matchedBucket && rawTarget && !isLatest && !rawTarget.includes('/') && !rawTarget.includes('\\')) {
    const q = rawTarget.toLowerCase();
    matchedBucketIndex = sessionBuckets.findIndex(b => b.sessionId && b.sessionId.toLowerCase().startsWith(q));
    matchedBucket = matchedBucketIndex >= 0 ? sessionBuckets[matchedBucketIndex] : null;
  }
  if (!matchedBucket && sessionBuckets.length > 1) {
    const fileStat = await stat(filePath).catch(() => null);
    const ranked = [];
    for (let b = 0; b < sessionBuckets.length; b++) {
      if (visited.has(bucketVisitKey(sessionBuckets[b], b))) continue;
      const s = summarizeAuditEvents(sessionBuckets[b].events, filePath, fileStat?.mtimeMs ?? 0);
      if (!s) continue;
      let wsMatch = false;
      if (targetWorkspaceReal && s.workspace) {
        const loggedReal = await realpath(s.workspace).catch(() => resolve(s.workspace));
        wsMatch = loggedReal === targetWorkspaceReal;
      }
      ranked.push({ ...s, _bucketIndex: b, bucket: sessionBuckets[b], wsMatch, resumable: isResumableAuditSummary(s) });
    }
    const wsResumable = ranked.filter(r => r.wsMatch && r.resumable).sort(compareAuditSessionRecency);
    const anyResumable = ranked.filter(r => r.resumable).sort(compareAuditSessionRecency);
    const chosen = wsResumable[0] || anyResumable[0] || ranked.sort(compareAuditSessionRecency)[0] || null;
    matchedBucket = chosen?.bucket || null;
    matchedBucketIndex = chosen ? chosen._bucketIndex : -1;
  }
  if (!matchedBucket && sessionBuckets.length === 1) {
    matchedBucket = sessionBuckets[0];
    matchedBucketIndex = 0;
  }
  const events = matchedBucket?.events || sessionBuckets.at(-1)?.events || allEvents;
  const resolvedBucketIndex = matchedBucketIndex >= 0 ? matchedBucketIndex : Math.max(0, sessionBuckets.length - 1);
  const visitKey = bucketVisitKey(matchedBucket, resolvedBucketIndex);
  visited.add(visitKey);

  // Keep only events after the last session.reset or session.resumed.
  let startIdx = 0;
  const sessionStartEvent = events.find(e => e?.type === 'session.start') || null;
  let resumeAnchorEvent = sessionStartEvent;
  let midResumedFrom = sessionStartEvent?.data?.resumedFrom || null;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'session.reset' || events[i]?.type === 'session.resumed') {
      startIdx = i + 1;
      resumeAnchorEvent = events[i]?.type === 'session.resumed' ? events[i] : null;
      midResumedFrom = events[i]?.type === 'session.resumed'
        ? (events[i]?.data?.resumedFrom || null)
        : null;
      break;
    }
  }
  const activeEvents = events.slice(startIdx);

  // Restore latest active plan and Codex reviewer threadId from the active segment.
  let restoredPlan = [];
  let restoredReviewerThreadId = null;
  for (const ev of activeEvents) {
    if (ev?.type === 'plan.updated' && Array.isArray(ev?.data?.steps)) {
      restoredPlan = ev.data.steps;
    } else if (ev?.type === 'review.result' && ev?.data?.backend === 'codex' && ev?.data?.threadId) {
      restoredReviewerThreadId = ev.data.threadId;
    }
  }

  // If the segment had committed context compaction, start from the latest committed summary and replay turns after it.
  const { summaryIdx, summaryText, summaryPausedOmitted } = findCommittedSummary(activeEvents);

  const contents = [];
  let hasSummary = false;
  let pausedContentOmitted = Boolean(
    summaryPausedOmitted ||
    resumeAnchorEvent?.data?.pausedContentOmitted ||
    resumeAnchorEvent?.data?.hadPausedMessages ||
    midResumedFrom?.pausedContentOmitted ||
    activeEvents.some(e => e?.type === 'audit.paused' || e?.data?.pausedContentOmitted || e?.data?.hadPausedMessages),
  );
  let inheritedTurns = 0;
  let inheritedLastPrompt = '';
  let inheritedLastReply = '';
  let inheritedRecentTurns = [];
  let inheritedSummaryPreview = '';

  function sanitizeRestoredMessagesForProvider(messages) {
    const out = [];
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object' || !Array.isArray(msg.parts)) continue;
      const role = msg.role === 'model' ? 'model' : 'user';
      const cleanParts = [];
      for (const part of msg.parts) {
        if (!part || typeof part !== 'object') continue;
        if (part.inlineData) {
          if (typeof part.inlineData.data === 'string' && !part.inlineData.omitted) {
            cleanParts.push({ inlineData: part.inlineData });
          } else {
            const mime = part.inlineData.mimeType || 'media';
            cleanParts.push({ text: `[attachment omitted in audit: ${mime}]` });
          }
          continue;
        }
        if (part.functionCall) {
          const argsStr = JSON.stringify(part.functionCall.args ?? {}).slice(0, 500);
          cleanParts.push({ text: `[Tool call: ${part.functionCall.name || 'tool'}(${argsStr})]` });
          continue;
        }
        if (part.functionResponse) {
          const respStr = JSON.stringify(part.functionResponse.response ?? {}).slice(0, 1000);
          cleanParts.push({ text: `[Tool result: ${part.functionResponse.name || 'tool'} -> ${respStr}]` });
          continue;
        }
        if (part.thought) continue;
        if (typeof part.text === 'string' && part.text) {
          cleanParts.push({ text: part.text });
        }
      }
      if (!cleanParts.length) continue;
      if (out.length && out.at(-1).role === role) {
        out.at(-1).parts.push(...cleanParts);
      } else {
        out.push({ role, parts: cleanParts });
      }
    }
    return out;
  }

  function extractFallbackMetaFromRestoredMessages(msgs) {
    let fbSummary = '';
    let fbLastPrompt = '';
    let fbLastReply = '';
    const fbTurns = [];
    const isToolResultMsg = m => {
      if (!m || m.role !== 'user' || !Array.isArray(m.parts)) return false;
      if (m.parts.some(p => Boolean(p?.functionResponse))) return true;
      const texts = m.parts.map(p => (typeof p?.text === 'string' ? p.text.trim() : '')).filter(Boolean);
      return texts.some(t => t.startsWith('[Tool result:'));
    };
    const extractModelVisibleReply = m => {
      if (!m || m.role !== 'model' || !Array.isArray(m.parts)) return '';
      const nonToolParts = m.parts
        .map(p => (typeof p?.text === 'string' ? p.text.trim() : ''))
        .filter(t => t && !t.startsWith('[Tool call:'));
      return nonToolParts.join('\n').trim();
    };
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || m.role !== 'user' || !Array.isArray(m.parts)) continue;
      const uText = m.parts.map(p => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n').trim();
      if (!uText) continue;
      if (uText === 'Recall the summary of our earlier conversation.') {
        const nextM = msgs[i + 1];
        if (nextM?.role === 'model' && Array.isArray(nextM.parts)) {
          fbSummary = nextM.parts.map(p => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n').trim();
        }
        continue;
      }
      if (uText.startsWith('[Restored active task checklist]\n')) continue;
      if (isToolResultMsg(m)) continue;
      let bestReply = '';
      let fallbackModelText = '';
      let j = i + 1;
      while (j < msgs.length) {
        const cur = msgs[j];
        if (cur?.role === 'user') {
          if (isToolResultMsg(cur)) {
            j++;
            continue;
          }
          break;
        }
        if (cur?.role === 'model' && Array.isArray(cur.parts)) {
          const vis = extractModelVisibleReply(cur);
          if (vis && vis !== '[Restored prior context.]') bestReply = vis;
          const allTxt = cur.parts.map(p => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n').trim();
          if (allTxt && allTxt !== '[Restored prior context.]') fallbackModelText = allTxt;
        }
        j++;
      }
      const resolvedReply = bestReply || fallbackModelText;
      if (resolvedReply) {
        fbLastPrompt = uText.replace(/\s+/g, ' ').trim().slice(0, 140);
        fbLastReply = resolvedReply;
        fbTurns.push({ userText: uText, reply: resolvedReply, status: 'completed', actionCount: 0 });
      }
      i = j - 1;
    }
    return {
      summaryPreview: fbSummary,
      lastPrompt: fbLastPrompt,
      lastReply: fbLastReply,
      recentTurns: fbTurns.slice(-3),
      turnCount: fbTurns.length,
    };
  }

  const warnings = [];
  if (tornLines > 0) {
    warnings.push(`Skipped ${tornLines} corrupted/truncated JSONL ${tornLines === 1 ? 'line' : 'lines'} in audit log.`);
  }

  // Seed independent structured metadata persisted on resumedFrom (survives missing parents or >4 chains).
  if (midResumedFrom && typeof midResumedFrom === 'object') {
    if (!restoredPlan.length && Array.isArray(midResumedFrom.plan) && midResumedFrom.plan.length) {
      restoredPlan = midResumedFrom.plan
        .filter(s => s && typeof s.step === 'string' && s.step.trim())
        .map(s => ({ step: s.step.trim(), status: s.status === 'done' || s.status === 'in_progress' ? s.status : 'pending' }));
    }
    if (!restoredReviewerThreadId && typeof midResumedFrom.reviewerThreadId === 'string' && midResumedFrom.reviewerThreadId.trim()) {
      restoredReviewerThreadId = midResumedFrom.reviewerThreadId.trim();
    }
    if (typeof midResumedFrom.lastPrompt === 'string' && midResumedFrom.lastPrompt.trim()) {
      inheritedLastPrompt = midResumedFrom.lastPrompt.trim();
    }
    if (typeof midResumedFrom.lastReply === 'string' && midResumedFrom.lastReply.trim()) {
      inheritedLastReply = midResumedFrom.lastReply.trim();
    }
    if (Array.isArray(midResumedFrom.recentTurns) && midResumedFrom.recentTurns.length) {
      inheritedRecentTurns = midResumedFrom.recentTurns.slice(-3);
    }
    if (typeof midResumedFrom.summaryPreview === 'string' && midResumedFrom.summaryPreview.trim()) {
      inheritedSummaryPreview = midResumedFrom.summaryPreview.trim();
    }
  }

  // If this segment began with a --resume or /resume and was not later compacted,
  // prefer the exact recorded restoredContents snapshot when available (survives missing/deleted parents),
  // and chain-read the parent session (if still reachable) for metadata or legacy logs without restoredContents.
  if (!summaryText && !summaryPausedOmitted) {
    const savedRestoredContents = Array.isArray(resumeAnchorEvent?.data?.restoredContents)
      ? resumeAnchorEvent.data.restoredContents
      : null;
    if (savedRestoredContents?.length) {
      const sanitized = sanitizeRestoredMessagesForProvider(savedRestoredContents);
      contents.push(...sanitized);
      if (sanitized.some(m => m.role === 'user' && m.parts?.some(p => p?.text === 'Recall the summary of our earlier conversation.'))) {
        hasSummary = true;
      }
      if (Number.isFinite(Number(midResumedFrom?.turnsRestored)) && Number(midResumedFrom.turnsRestored) > 0) {
        inheritedTurns = Number(midResumedFrom.turnsRestored);
      }
      const fb = extractFallbackMetaFromRestoredMessages(sanitized);
      if (!inheritedTurns && fb.turnCount > 0) inheritedTurns = fb.turnCount;
      if (!inheritedLastPrompt && fb.lastPrompt) inheritedLastPrompt = fb.lastPrompt;
      if (!inheritedLastReply && fb.lastReply) inheritedLastReply = fb.lastReply;
      if (!inheritedRecentTurns.length && fb.recentTurns.length) inheritedRecentTurns = fb.recentTurns;
      if (!inheritedSummaryPreview && fb.summaryPreview) inheritedSummaryPreview = fb.summaryPreview;
    }
    if (midResumedFrom?.filePath && _depth < 3 && visited.size < 4) {
      const parentReal = await realpath(expandHomePath(midResumedFrom.filePath)).catch(() => resolve(expandHomePath(midResumedFrom.filePath)));
      const parentSessionId = midResumedFrom.sessionId || null;
      const isSameFileLegacyParent = !parentSessionId && parentReal === realFilePath;
      const parentVisitKey = parentSessionId ? `${parentReal}::${parentSessionId}` : `${parentReal}::#legacy`;
      if (!visited.has(parentVisitKey)) {
        const parent = await loadAuditSessionContext(midResumedFrom.filePath, {
          defaultDir,
          auditDirs,
          workspace,
          sessionId: parentSessionId,
          maxObservationChars,
          _visited: visited,
          _depth: _depth + 1,
          _requireLegacyBucket: isSameFileLegacyParent,
        }).catch(() => null);
        if (parent) {
          if (!contents.length && parent.context?.contents?.length) {
            contents.push(...parent.context.contents);
          }
          if (parent.hadSummary) hasSummary = true;
          if (parent.pausedContentOmitted) pausedContentOmitted = true;
          if (!inheritedTurns) inheritedTurns = parent.turnsRestored || 0;
          if (!inheritedLastPrompt && parent.lastPrompt) inheritedLastPrompt = parent.lastPrompt;
          if (!inheritedLastReply && parent.lastReply) inheritedLastReply = parent.lastReply;
          if (!inheritedRecentTurns.length && Array.isArray(parent.recentTurns)) inheritedRecentTurns = parent.recentTurns;
          if (!inheritedSummaryPreview && parent.summaryPreview) inheritedSummaryPreview = parent.summaryPreview;
          if (!restoredPlan.length && parent.plan?.length) restoredPlan = parent.plan;
          if (!restoredReviewerThreadId && parent.reviewerThreadId) restoredReviewerThreadId = parent.reviewerThreadId;
        } else {
          warnings.push(`Parent session log (${basename(midResumedFrom.filePath)}) was unavailable; restored from saved snapshot.`);
        }
      }
    }
  }

  let keptMeta = null;
  if (summaryText) {
    contents.push({ role: 'user', parts: [{ text: 'Recall the summary of our earlier conversation.' }] });
    contents.push({ role: 'model', parts: [{ text: summaryText }] });
    hasSummary = true;
    const summaryEv = activeEvents[summaryIdx];
    const keptMessages = Array.isArray(summaryEv?.data?.keptMessages) ? summaryEv.data.keptMessages : [];
    if (keptMessages.length) {
      const sanitizedKept = sanitizeRestoredMessagesForProvider(keptMessages);
      keptMeta = extractFallbackMetaFromRestoredMessages(sanitizedKept);
      for (const restored of sanitizedKept) {
        if (contents.length && contents.at(-1).role === restored.role) {
          contents.at(-1).parts.push(...restored.parts);
        } else {
          contents.push(restored);
        }
      }
    }
  } else if (summaryPausedOmitted) {
    // Do NOT inject synthetic omission placeholders as model summaries; only restore safe keptMessages.
    const summaryEv = activeEvents[summaryIdx];
    const keptMessages = Array.isArray(summaryEv?.data?.keptMessages) ? summaryEv.data.keptMessages : [];
    if (keptMessages.length) {
      const sanitizedKept = sanitizeRestoredMessagesForProvider(keptMessages);
      keptMeta = extractFallbackMetaFromRestoredMessages(sanitizedKept);
      for (const restored of sanitizedKept) {
        if (contents.length && contents.at(-1).role === restored.role) {
          contents.at(-1).parts.push(...restored.parts);
        } else {
          contents.push(restored);
        }
      }
    }
  }

  const replayEvents = summaryIdx >= 0 ? activeEvents.slice(summaryIdx + 1) : activeEvents;
  const turns = new Map();
  const turnOrder = [];
  let replayActiveTurnId = null;

  function normalizeUserPartsText(parts) {
    if (!Array.isArray(parts)) return '';
    return parts
      .map(p => {
        if (!p || typeof p !== 'object') return '';
        if (typeof p.text === 'string') {
          return p.text.replace(/^\[attachment omitted in audit:\s*([^\]]+)\]$/, '[attachment: $1]').trim();
        }
        if (p.inlineData) return `[attachment: ${p.inlineData.mimeType || 'media'}]`;
        return '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  }

  function coalesceAndNormalizeUserParts(parts) {
    if (!Array.isArray(parts)) return '';
    // Matches agent.mjs adjacent text-part coalescing (`prev.text += part.text`) while normalizing attachment markers.
    const segments = [];
    for (const p of parts) {
      if (!p || typeof p !== 'object') continue;
      if (typeof p.text === 'string') {
        const omitMatch = p.text.match(/^\[attachment omitted in audit:\s*([^\]]+)\]$/);
        if (omitMatch) {
          segments.push({ kind: 'attach', text: `[attachment: ${omitMatch[1]}]` });
        } else if (segments.length && segments.at(-1).kind === 'text') {
          segments.at(-1).text += p.text;
        } else {
          segments.push({ kind: 'text', text: p.text });
        }
      } else if (p.inlineData) {
        segments.push({ kind: 'attach', text: `[attachment: ${p.inlineData.mimeType || 'media'}]` });
      }
    }
    return segments
      .map(s => s.text.trim())
      .filter(Boolean)
      .join('\n')
      .trim();
  }

  function isUserPromptAlreadyInContents(rawParts, fallbackLabel = '') {
    const rawForms = [
      normalizeUserPartsText(rawParts),
      coalesceAndNormalizeUserParts(rawParts),
      String(fallbackLabel || '').trim(),
    ].filter(Boolean);
    const forms = new Set();
    for (const f of rawForms) {
      forms.add(f);
      forms.add(sanitizeSecretText(f));
    }
    if (!forms.size) return false;
    return contents.some(m => {
      if (m?.role !== 'user' || !Array.isArray(m.parts)) return false;
      const mNorm = normalizeUserPartsText(m.parts);
      const mCoal = coalesceAndNormalizeUserParts(m.parts);
      for (const f of forms) {
        if (mNorm === f || mCoal === f || mNorm.endsWith(`\n${f}`) || mCoal.endsWith(`\n${f}`)) return true;
        if (m.parts.some(p => typeof p?.text === 'string' && p.text.trim() === f)) return true;
      }
      return false;
    });
  }

  function findReplayBackgroundExit(launchData, launchEvent) {
    if (!launchData || launchData.background !== true) return null;
    const startIdx = launchEvent ? activeEvents.indexOf(launchEvent) : -1;
    for (let bgIdx = startIdx + 1; bgIdx < activeEvents.length; bgIdx++) {
      const bgEv = activeEvents[bgIdx];
      if (bgEv?.type !== 'background.exit' || !bgEv.data) continue;
      if (launchData.jobId && bgEv.data.jobId && bgEv.data.jobId !== launchData.jobId) continue;
      if (launchData.jobId && bgEv.data.jobId && bgEv.data.jobId === launchData.jobId) {
        if (!launchData.callId || !bgEv.data.originCallId || bgEv.data.originCallId === launchData.callId) {
          return bgEv.data;
        }
      }
      if (!launchData.jobId && launchData.callId && bgEv.data.originCallId && bgEv.data.originCallId === launchData.callId) {
        return bgEv.data;
      }
    }
    return null;
  }

  function formatRestoredShellOutcome(data = {}, bgExit = null) {
    if (data.background === true) {
      if (data.status !== 'ok') return `background ${data.status || 'error'}`;
      if (!bgExit) return 'background running';
      if (typeof bgExit.exitCode === 'number' && Number.isFinite(bgExit.exitCode)) {
        return `background exit ${bgExit.exitCode}`;
      }
      if (bgExit.status === 'stopped') return 'background stopped';
      return `background ${bgExit.status || 'exited'}`;
    }
    if (typeof data.exitCode === 'number' && Number.isFinite(data.exitCode)) {
      return `exit ${data.exitCode}`;
    }
    if (data.signal) return `signal ${data.signal}`;
    return data.status === 'ok' ? 'exit 0' : (data.status || 'error');
  }

  function formatRestoredToolAction(data = {}, bgExit = null) {
    const tool = data.tool || 'tool';
    if (tool === 'shell') {
      const cmd = String(data.command || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      return `shell \`${cmd}\` (${formatRestoredShellOutcome(data, bgExit)})`;
    }
    if (data.path) {
      return `${tool} ${data.path}${data.status && data.status !== 'ok' ? ` (${data.status})` : ''}`;
    }
    return `${tool}${data.status && data.status !== 'ok' ? ` (${data.status})` : ''}`;
  }

  function formatRestoredToolObservation(data = {}, bgExit = null) {
    if (data.pausedContentOmitted) return null;
    const tool = data.tool || 'tool';
    if (tool === 'shell') {
      const cmd = String(data.command || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      const exitLabel = formatRestoredShellOutcome(data, bgExit);
      const stdout = String(data.modelStdout ?? data.stdout ?? '').trim();
      const stderr = String(data.modelStderr ?? data.stderr ?? '').trim();
      const bgTail = typeof bgExit?.outputTail === 'string' ? bgExit.outputTail.trim() : '';
      const errMsg = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : '';
      const lines = [`- shell \`${cmd}\` (${exitLabel})`];
      if (stdout) lines.push(`  stdout: ${stdout.slice(0, 1200)}${stdout.length > 1200 ? '…' : ''}`);
      if (stderr) lines.push(`  stderr: ${stderr.slice(0, 800)}${stderr.length > 800 ? '…' : ''}`);
      if (bgTail && !stdout) lines.push(`  output: ${bgTail.slice(-800)}`);
      if (errMsg && !stderr) lines.push(`  error: ${errMsg.slice(0, 400)}`);
      const nonZeroBg = data.background === true && (!bgExit || bgExit.status !== 'exited' || bgExit.exitCode !== 0);
      return lines.length > 1 || nonZeroBg || (data.exitCode != null && data.exitCode !== 0) || data.status !== 'ok'
        ? lines.join('\n')
        : null;
    }
    const res = data.result && typeof data.result === 'object' ? data.result : null;
    if (tool === 'read_file' || tool === 'search_files' || tool === 'find_files' || tool === 'list_directory' || tool === 'web_fetch' || tool === 'delegate_explore') {
      const targetLabel = data.path || data.question || data.url || '';
      const errText = typeof data.error === 'string' ? data.error.trim() : (typeof res?.error === 'string' ? res.error.trim() : '');
      if (errText) return `- ${tool}${targetLabel ? ` ${targetLabel}` : ''}: error: ${errText.slice(0, 400)}`;
      if (data.media === true || res?.media === true) {
        const mime = data.mimeType || res?.mimeType || 'media';
        return `- ${tool}${targetLabel ? ` ${targetLabel}` : ''}: [attachment omitted in audit: ${mime}]`;
      }
      const excerpt = typeof res?.answer === 'string' ? res.answer.trim()
        : typeof res?.text === 'string' ? res.text.trim()
          : typeof res?.content === 'string' ? res.content.trim()
            : Array.isArray(res?.matches) ? res.matches.slice(0, 10).map(m => (typeof m === 'string' ? m : `${m.path || ''}:${m.line || ''} ${m.text || ''}`)).join('\n')
              : Array.isArray(res?.files) ? res.files.slice(0, 20).join(', ')
                : Array.isArray(res?.entries) ? res.entries.slice(0, 20).join(', ')
                  : '';
      if (!excerpt) return null;
      return `- ${tool}${targetLabel ? ` ${targetLabel}` : ''}:\n  ${excerpt.slice(0, 800).replace(/\n/g, '\n  ')}${excerpt.length > 800 ? '…' : ''}`;
    }
    if (tool === 'background_job') {
      const tail = typeof res?.output === 'string' ? res.output.trim() : '';
      const errText = typeof data.error === 'string' ? data.error.trim() : (typeof res?.error === 'string' ? res.error.trim() : '');
      if (!tail && !errText) return null;
      const body = errText ? `error: ${errText.slice(0, 400)}` : tail.slice(-800);
      return `- background_job ${res?.jobId || ''} (${res?.status || data.status || 'ok'}):\n  ${body.replace(/\n/g, '\n  ')}`;
    }
    if (editToolNames.has(tool)) {
      const diag = typeof res?.diagnostics?.error === 'string' ? res.diagnostics.error.trim() : '';
      const errText = typeof data.error === 'string' ? data.error.trim() : '';
      if (errText || diag) {
        return `- ${tool} ${data.path || ''}: ${(errText || diag).slice(0, 400)}`;
      }
    }
    return null;
  }

  function makeReplayTurnEntry(turnId, userText, extra = {}) {
    return {
      turnId,
      userText,
      steers: [],
      actions: [],
      observations: [],
      diffs: [],
      patchDiffs: [],
      hasFileSideEffects: false,
      finalText: '',
      intermediateText: '',
      reply: '',
      modelErrors: [],
      latestRound: 0,
      latestRoundExpectedCalls: 0,
      latestRoundCompletedCalls: 0,
      status: 'in_progress',
      ...extra,
    };
  }

  // If summaryIdx was a committed inline compaction inside an active turn, reconstruct that open turn
  // (including its pre-compaction steers, tool.result actions, and file.changes diffs) before processing
  // post-compaction events so omitted-turnId tool.result / turn.end events attach cleanly.
  if (summaryIdx >= 0) {
    let openPreSummaryStart = null;
    let openPreSummaryIdx = -1;
    for (let k = 0; k < summaryIdx; k++) {
      const pre = activeEvents[k];
      if (!pre || typeof pre !== 'object') continue;
      if (pre.type === 'turn.start') {
        openPreSummaryStart = pre;
        openPreSummaryIdx = k;
      } else if (pre.type === 'turn.end') {
        openPreSummaryStart = null;
        openPreSummaryIdx = -1;
      }
    }
    if (openPreSummaryStart) {
      const preTurnId = openPreSummaryStart.turnId ?? '__open_pre_summary__';
      const userParts = Array.isArray(openPreSummaryStart.data?.parts) ? openPreSummaryStart.data.parts : [];
      const rawUserText = coalesceAndNormalizeUserParts(userParts) || normalizeUserPartsText(userParts) || String(openPreSummaryStart.data?.label || '').trim();
      const userText = rawUserText ? sanitizeSecretText(rawUserText) : '';
      const alreadyInContents = isUserPromptAlreadyInContents(userParts, openPreSummaryStart.data?.label || '');
      const entry = makeReplayTurnEntry(preTurnId, userText, { alreadyInContents });
      for (let k = openPreSummaryIdx + 1; k < summaryIdx; k++) {
        const pre = activeEvents[k];
        if (!pre || typeof pre !== 'object') continue;
        if (pre.turnId != null && openPreSummaryStart.turnId != null && pre.turnId !== openPreSummaryStart.turnId) continue;
        const preData = pre.data || {};
        if (pre.type === 'turn.steer') {
          const notes = Array.isArray(preData.notes) ? preData.notes.map(String).filter(Boolean) : [];
          if (notes.length) entry.steers.push(...notes);
        } else if (pre.type === 'tool.result') {
          const preBgExit = preData.tool === 'shell' && preData.background === true ? findReplayBackgroundExit(preData, pre) : null;
          entry.actions.push(formatRestoredToolAction(preData, preBgExit));
          const obs = formatRestoredToolObservation(preData, preBgExit);
          if (obs) entry.observations.push(obs);
        } else if (pre.type === 'file.changes' && Array.isArray(preData.files)) {
          if (preData.files.length) entry.hasFileSideEffects = true;
          for (const f of preData.files) {
            if (f?.diff && entry.diffs.length < 6) entry.diffs.push(String(f.diff).slice(0, 2000));
          }
        }
      }
      turns.set(preTurnId, entry);
      turnOrder.push(entry);
      replayActiveTurnId = preTurnId;
    }
  }

  for (let rIdx = 0; rIdx < replayEvents.length; rIdx++) {
    const event = replayEvents[rIdx];
    if (!event || typeof event !== 'object') continue;
    const { type, data = {} } = event;
    if (type === 'turn.start') {
      const turnId = event.turnId ?? null;
      replayActiveTurnId = turnId;
      if (turnId !== null) {
        const userParts = Array.isArray(data.parts) ? data.parts : [];
        const userText = userParts
          .map(p => (typeof p?.text === 'string' ? p.text : p?.inlineData ? `[attachment: ${p.inlineData.mimeType || 'media'}]` : ''))
          .filter(Boolean)
          .join('\n')
          .trim();
        const entry = makeReplayTurnEntry(turnId, userText || String(data.label || '').trim());
        turns.set(turnId, entry);
        turnOrder.push(entry);
      }
      continue;
    }
    const turnId = event.turnId ?? replayActiveTurnId;
    if (type === 'turn.steer' && turnId !== null) {
      const turn = turns.get(turnId);
      const notes = Array.isArray(data.notes) ? data.notes.map(String).filter(Boolean) : [];
      if (turn && notes.length) turn.steers.push(...notes);
    } else if (type === 'turn.undo') {
      const userNote = data.contextNote?.user || (Array.isArray(data.files) && data.files.length
        ? `[User ran /undo and reverted my previous turn's file edits: ${data.files.map(f => `${f.action || 'reverted'} ${f.path}`).join(', ')}.]`
        : '');
      const assistantNote = data.contextNote?.assistant || 'Understood — those file edits were reverted on disk.';
      if (userNote) {
        turnOrder.push(makeReplayTurnEntry(null, userNote, {
          isSyntheticUndo: true,
          reply: assistantNote,
          finalText: assistantNote,
          status: 'completed',
        }));
      }
    } else if (type === 'subagent.trace' && turnId !== null) {
      const turn = turns.get(turnId);
      if (turn && eventContainsMultimodalMedia(event)) {
        turn.observations.push('- delegate_explore: [attachment omitted in audit: subagent media]');
      }
    } else if (type === 'tool.result' && turnId !== null) {
      const turn = turns.get(turnId);
      if (!turn) continue;
      const bgExit = data.tool === 'shell' && data.background === true ? findReplayBackgroundExit(data, event) : null;
      turn.actions.push(formatRestoredToolAction(data, bgExit));
      const obs = formatRestoredToolObservation(data, bgExit);
      if (obs) turn.observations.push(obs);
      if ((event.round ?? turn.latestRound) === turn.latestRound && data.status !== 'cancelled') {
        turn.latestRoundCompletedCalls++;
      }
    } else if (type === 'file.changes' && turnId !== null) {
      const turn = turns.get(turnId);
      if (!turn || !Array.isArray(data.files)) continue;
      if (data.files.length) turn.hasFileSideEffects = true;
      for (const f of data.files) {
        if (f?.diff && turn.diffs.length < 6) {
          turn.diffs.push(String(f.diff).slice(0, 2000));
        }
      }
    } else if (type === 'turn.patch' && turnId !== null) {
      const turn = turns.get(turnId);
      if (!turn || !Array.isArray(data.files)) continue;
      if (data.files.length) turn.hasFileSideEffects = true;
      for (const f of data.files) {
        if (f?.diff && turn.patchDiffs.length < 8) {
          turn.patchDiffs.push(String(f.diff).slice(0, 2500));
        }
      }
    } else if (type === 'model.error' && turnId !== null) {
      const turn = turns.get(turnId);
      if (turn && typeof data.error === 'string' && data.error.trim()) {
        turn.modelErrors.push(data.error.trim().slice(0, 240));
      }
    } else if (type === 'model.response' && turnId !== null) {
      const turn = turns.get(turnId);
      if (!turn) continue;
      const callCount = Array.isArray(data.toolCalls) ? data.toolCalls.length : 0;
      const evRound = event.round ?? (turn.latestRound + 1);
      if (evRound >= turn.latestRound) {
        turn.latestRound = evRound;
        turn.latestRoundExpectedCalls = callCount;
        turn.latestRoundCompletedCalls = 0;
      }
      if (typeof data.text === 'string' && data.text.trim()) {
        if (callCount > 0) {
          turn.intermediateText = data.text.trim();
        } else {
          turn.finalText = data.text.trim();
        }
      }
    } else if (type === 'turn.end' && turnId !== null) {
      replayActiveTurnId = null;
      const turn = turns.get(turnId);
      const status = data.status || 'completed';
      if (!turn) {
        // Inline compaction occurred mid-turn: the turn started BEFORE summaryIdx.
        // If it rolled back cleanly without preservedProgress, do NOT append its reply; otherwise attach if not already kept.
        if ((status === 'cancelled' || status === 'error') && !data.preservedProgress) {
          continue;
        }
        if (summaryIdx >= 0 && typeof data.finalReply === 'string' && data.finalReply.trim()) {
          const priorStart = activeEvents.slice(0, summaryIdx).reverse().find(e => e?.type === 'turn.start' && e.turnId === turnId);
          if (priorStart) {
            const userParts = Array.isArray(priorStart.data?.parts) ? priorStart.data.parts : [];
            const userText = coalesceAndNormalizeUserParts(userParts) || normalizeUserPartsText(userParts);
            const alreadyKept = isUserPromptAlreadyInContents(userParts, priorStart.data?.label || '');
            if (alreadyKept) {
              if (contents.length && contents.at(-1).role === 'model') {
                contents.at(-1).parts.push({ text: data.finalReply.trim() });
              } else {
                contents.push({ role: 'model', parts: [{ text: data.finalReply.trim() }] });
              }
            } else {
              const entry = makeReplayTurnEntry(turnId, userText || String(priorStart.data?.label || '').trim(), {
                reply: data.finalReply.trim(),
                finalText: data.finalReply.trim(),
                status,
              });
              turns.set(turnId, entry);
              turnOrder.push(entry);
            }
          }
        }
        continue;
      }
      if ((status === 'cancelled' || status === 'error') && !data.preservedProgress && !turn.hasFileSideEffects && !(Number(data.filesChanged) > 0)) {
        turns.delete(turnId);
        const idx = turnOrder.indexOf(turn);
        if (idx >= 0) turnOrder.splice(idx, 1);
        continue;
      }
      turn.status = status;
      if (typeof data.finalReply === 'string' && data.finalReply.trim()) {
        turn.reply = data.finalReply.trim();
      } else if ((status === 'cancelled' || status === 'error') && data.preservedProgress && typeof data.rollbackNote === 'string' && data.rollbackNote.trim()) {
        turn.reply = data.rollbackNote.trim();
      }
    }
  }

  let turnsRestored = inheritedTurns;
  let lastPrompt = inheritedLastPrompt;
  let lastReply = inheritedLastReply;
  const recentTurns = [...inheritedRecentTurns];

  // Account for completed turns retained inside background/inline compaction keptMessages
  // (excluding any open pre-summary turn that is already tracked in turnOrder with alreadyInContents).
  if (keptMeta && keptMeta.turnCount > 0) {
    const openAlreadyCounted = turnOrder.some(t => t.alreadyInContents) ? 1 : 0;
    const retainedCompletedCount = Math.max(0, keptMeta.turnCount - openAlreadyCounted);
    if (retainedCompletedCount > 0) {
      turnsRestored += retainedCompletedCount;
      if (keptMeta.lastPrompt) lastPrompt = keptMeta.lastPrompt;
      if (keptMeta.lastReply) lastReply = keptMeta.lastReply;
      if (keptMeta.recentTurns.length) {
        recentTurns.push(...keptMeta.recentTurns.slice(-retainedCompletedCount));
        if (recentTurns.length > 3) recentTurns.splice(0, recentTurns.length - 3);
      }
    }
  }

  let remainingObsBudget = Math.max(0, Number(maxObservationChars) || 0);
  let lastTurnInterrupted = false;
  for (let idx = 0; idx < turnOrder.length; idx++) {
    const turn = turnOrder[idx];
    if (!turn.userText) continue;
    const isRecent = idx >= turnOrder.length - 2;
    const isRecentObs = idx >= turnOrder.length - 3;
    const isInterrupted = turn.status !== 'completed';
    const replyBlocks = [];
    if (turn.actions.length) {
      const shown = turn.actions.slice(0, 20).join('; ');
      const extra = turn.actions.length > 20 ? ` (+${turn.actions.length - 20} more)` : '';
      replyBlocks.push(`[Actions taken: ${shown}${extra}]`);
    }
    if (isRecentObs && turn.observations.length && remainingObsBudget > 100) {
      const chosenObs = [];
      let used = 0;
      const perTurnCap = Math.min(remainingObsBudget, 6000);
      for (const obs of turn.observations) {
        if (used + obs.length + 1 > perTurnCap) {
          const room = perTurnCap - used - 2;
          if (room > 120) {
            chosenObs.push(obs.slice(0, room) + '…');
            used = perTurnCap;
          }
          break;
        }
        chosenObs.push(obs);
        used += obs.length + 1;
      }
      const chosenSet = new Set(chosenObs);
      for (const obs of turn.observations) {
        if (omittedAuditMediaPattern.test(obs) && !chosenSet.has(obs)) {
          chosenObs.push(obs);
          chosenSet.add(obs);
        }
      }
      if (chosenObs.length) {
        remainingObsBudget = Math.max(0, remainingObsBudget - used);
        replyBlocks.push('[Tool observations]\n' + chosenObs.join('\n'));
      }
    } else if (turn.observations.length) {
      const mediaMarkers = turn.observations.filter(o => omittedAuditMediaPattern.test(o));
      if (mediaMarkers.length) {
        replyBlocks.push('[Tool observations]\n' + mediaMarkers.join('\n'));
      }
    }
    const effectiveDiffs = turn.patchDiffs.length ? turn.patchDiffs : turn.diffs;
    if (isRecent && effectiveDiffs.length) {
      replyBlocks.push('[Recent file diffs]\n' + effectiveDiffs.join('\n').slice(0, 6000));
    }

    let resolvedReply = '';
    if (!isInterrupted) {
      resolvedReply = turn.reply || turn.finalText || turn.intermediateText || '';
      if (resolvedReply) replyBlocks.push(resolvedReply);
    } else {
      lastTurnInterrupted = true;
      const incompleteCalls = Math.max(0, (turn.latestRoundExpectedCalls || 0) - (turn.latestRoundCompletedCalls || 0));
      const lastErr = turn.modelErrors.at(-1) || '';
      const details = [];
      if (lastErr) details.push(`error: ${lastErr}`);
      if (incompleteCalls > 0) details.push(`${incompleteCalls} tool ${incompleteCalls === 1 ? 'call' : 'calls'} did not complete`);
      if (turn.hasFileSideEffects) details.push('file edits were written on disk');
      const statusSummary = `[Previous turn interrupted (status: ${turn.status}${details.length ? `; ${details.join('; ')}` : ''})]`;
      if (turn.reply) {
        replyBlocks.push(turn.reply);
        if (!turn.reply.includes(turn.status)) replyBlocks.push(statusSummary);
        resolvedReply = turn.reply;
      } else if (turn.finalText) {
        replyBlocks.push(turn.finalText);
        replyBlocks.push(statusSummary);
        resolvedReply = turn.finalText;
      } else {
        if (turn.intermediateText) {
          replyBlocks.push(`[Last intermediate model note before interruption]\n${turn.intermediateText}`);
        }
        replyBlocks.push(statusSummary);
      }
    }
    if (!replyBlocks.length) continue;
    const promptWithSteers = turn.steers?.length
      ? `${turn.userText}\n${turn.steers.map(n => `[Mid-turn user steering]: ${n}`).join('\n')}`
      : turn.userText;
    if (turn.alreadyInContents) {
      // Preserve any mid-turn steers that arrived after inline compaction (not already inside keptMessages).
      if (turn.steers?.length) {
        const missingSteers = turn.steers.filter(note => {
          const marker = `[Mid-turn user steering]: ${note}`;
          return !contents.some(m => m?.role === 'user' && Array.isArray(m.parts) && m.parts.some(p => typeof p?.text === 'string' && p.text.includes(marker)));
        });
        if (missingSteers.length) {
          const steerText = missingSteers.map(n => `[Mid-turn user steering]: ${n}`).join('\n');
          if (contents.length && contents.at(-1).role === 'user') {
            contents.at(-1).parts.push({ text: steerText });
          } else {
            contents.push({ role: 'user', parts: [{ text: steerText }] });
          }
        }
      }
      if (contents.length && contents.at(-1).role === 'model') {
        contents.at(-1).parts.push({ text: replyBlocks.join('\n\n') });
      } else {
        contents.push({ role: 'model', parts: [{ text: replyBlocks.join('\n\n') }] });
      }
    } else {
      if (contents.length && contents.at(-1).role === 'user') {
        contents.push({ role: 'model', parts: [{ text: '[Restored prior context.]' }] });
      }
      contents.push({ role: 'user', parts: [{ text: promptWithSteers }] });
      contents.push({ role: 'model', parts: [{ text: replyBlocks.join('\n\n') }] });
    }
    if (!turn.isSyntheticUndo) {
      turnsRestored++;
      lastPrompt = turn.userText.replace(/\s+/g, ' ').trim().slice(0, 140);
      if (resolvedReply) lastReply = resolvedReply;
      recentTurns.push({
        userText: turn.userText,
        reply: resolvedReply,
        status: turn.status,
        actionCount: turn.actions.length,
      });
    }
  }
  if (pausedContentOmitted) {
    warnings.push('Some content was omitted while /audit pause was active.');
  }
  if (lastTurnInterrupted) {
    warnings.push('The last turn in this session was interrupted before completion; verify workspace state before continuing.');
  }
  if (contents.length && contents.at(-1).role === 'user') {
    contents.push({ role: 'model', parts: [{ text: '[Restored prior context.]' }] });
  }
  const trimmedRecentTurns = recentTurns.slice(-3);
  const summaryPreview = summaryText || inheritedSummaryPreview;

  if (restoredPlan.length && restoredPlan.every(item => item.status === 'done')) {
    restoredPlan = [];
  }
  // Remove any previously injected synthetic restored-checklist pairs before appending the current one
  // so chained --resume never accumulates duplicate checklist blocks.
  for (let i = contents.length - 1; i >= 0; i--) {
    const msg = contents[i];
    if (msg?.role === 'user' && msg.parts?.length === 1 && typeof msg.parts[0]?.text === 'string' && msg.parts[0].text.startsWith('[Restored active task checklist]\n')) {
      const nextMsg = contents[i + 1];
      if (nextMsg?.role === 'model' && nextMsg.parts?.length === 1 && nextMsg.parts[0]?.text === 'Noted — I have the active checklist ready to continue.') {
        contents.splice(i, 2);
      } else {
        contents.splice(i, 1);
      }
    }
  }
  if (restoredPlan.length) {
    const planLines = restoredPlan.map(item => `- [${item.status === 'done' ? 'x' : item.status === 'in_progress' ? '~' : ' '}] ${item.step}`).join('\n');
    contents.push({ role: 'user', parts: [{ text: '[Restored active task checklist]\n' + planLines }] });
    contents.push({ role: 'model', parts: [{ text: 'Noted — I have the active checklist ready to continue.' }] });
  }

  const totalBytes = Buffer.byteLength(JSON.stringify(contents));
  const estTokens = Math.ceil(totalBytes / 4);
  const sessionStart = events.find(e => e.type === 'session.start');
  const loggedWorkspace = sessionStart?.data?.environment?.workspace || null;
  let workspaceMismatch = false;
  if (targetWorkspaceReal && loggedWorkspace) {
    const loggedReal = await realpath(loggedWorkspace).catch(() => resolve(loggedWorkspace));
    workspaceMismatch = loggedReal !== targetWorkspaceReal;
  }
  return {
    filePath,
    sessionId: sessionStart?.sessionId || events[0]?.sessionId || null,
    turnsRestored,
    hadSummary: hasSummary,
    ...(pausedContentOmitted ? { pausedContentOmitted: true } : {}),
    ...(workspaceMismatch ? { workspaceMismatch: true } : {}),
    warnings,
    plan: restoredPlan,
    reviewerThreadId: restoredReviewerThreadId,
    model: sessionStart?.data?.model || null,
    provider: sessionStart?.data?.provider || null,
    workspace: loggedWorkspace,
    startedAt: sessionStart?.ts || events[0]?.ts || null,
    updatedAt: events.at(-1)?.ts || sessionStart?.ts || null,
    lastPrompt,
    lastReply,
    recentTurns: trimmedRecentTurns,
    summaryPreview,
    context: {
      contents,
      tokens: estTokens,
      upperBound: Math.ceil(totalBytes / 2),
      estimated: contents.length > 0,
      hasSummary,
    },
  };
}
