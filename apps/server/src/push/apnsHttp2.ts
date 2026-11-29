// @effect-diagnostics nodeBuiltinImport:off - APNs requires ES256 signing and a native HTTP/2 client.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";

export interface ApnsCredentials {
  readonly keyId: string;
  readonly teamId: string;
  readonly topic: string;
  readonly environment: "sandbox" | "production";
  readonly privateKeyPem: string;
}

export interface ApnsAlert {
  readonly title: string;
  readonly body: string;
  readonly environmentId: string;
  readonly threadId: string | null;
  readonly deepLink: string;
}

export interface ApnsResponse {
  readonly status: number;
  readonly reason: string | null;
  readonly apnsId: string | null;
}

export function parseApnsPrivateKey(pem: string) {
  const key = NodeCrypto.createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("APNs requires a P-256 private key.");
  }
  return key;
}

function apnsReason(body: string): string | null {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" &&
      value !== null &&
      "reason" in value &&
      typeof value.reason === "string" &&
      /^[A-Za-z0-9]{1,80}$/.test(value.reason)
      ? value.reason
      : null;
  } catch {
    return null;
  }
}

export function makeApnsHttp2Client() {
  const jwtLifetimeSeconds = 50 * 60;
  let cached:
    | { keyId: string; teamId: string; pem: string; issuedAt: number; jwt: string }
    | undefined;

  function authorization(credentials: ApnsCredentials, issuedAt: number): string {
    const { keyId, teamId, privateKeyPem } = credentials;
    if (
      cached !== undefined &&
      cached.keyId === keyId &&
      cached.teamId === teamId &&
      cached.pem === privateKeyPem &&
      issuedAt >= cached.issuedAt &&
      issuedAt - cached.issuedAt < jwtLifetimeSeconds
    ) {
      return cached.jwt;
    }
    const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: keyId })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ iss: teamId, iat: issuedAt })).toString(
      "base64url",
    );
    const unsigned = `${header}.${claims}`;
    const signature = NodeCrypto.sign("sha256", Buffer.from(unsigned), {
      key: parseApnsPrivateKey(privateKeyPem),
      dsaEncoding: "ieee-p1363",
    });
    const jwt = `${unsigned}.${signature.toString("base64url")}`;
    cached = { keyId, teamId, pem: privateKeyPem, issuedAt, jwt };
    return jwt;
  }

  return async (input: {
    readonly credentials: ApnsCredentials;
    readonly token: string;
    readonly alert: ApnsAlert;
    readonly nowMs: number;
    readonly signal: AbortSignal;
  }): Promise<ApnsResponse> => {
    const { credentials, token, alert, nowMs } = input;
    const jwt = authorization(credentials, Math.floor(nowMs / 1000));
    const host =
      credentials.environment === "sandbox"
        ? "https://api.sandbox.push.apple.com"
        : "https://api.push.apple.com";
    const payload = JSON.stringify({
      aps: {
        alert: { title: alert.title, body: alert.body },
        sound: "default",
        "thread-id":
          alert.threadId === null ? "t3-agent-alerts" : `${alert.environmentId}/${alert.threadId}`,
      },
      // Expo iOS reads userInfo.body as notification.content.data.
      body: {
        environmentId: alert.environmentId,
        threadId: alert.threadId,
        deepLink: alert.deepLink,
      },
    });
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10_000)]);
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const client = NodeHttp2.connect(host);
      let finished = false;
      const finish = (result: ApnsResponse | Error) => {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", abort);
        client.destroy();
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      const abort = () => finish(new Error("APNs request interrupted or timed out."));
      signal.addEventListener("abort", abort, { once: true });
      client.on("error", finish);
      try {
        const request = client.request({
          ":method": "POST",
          ":path": `/3/device/${token}`,
          authorization: `bearer ${jwt}`,
          "content-type": "application/json",
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-topic": credentials.topic,
        });
        let status: number | undefined;
        let apnsId: string | null = null;
        let responseBody = "";
        request.setEncoding("utf8");
        request.on("response", (headers) => {
          status = headers[":status"];
          apnsId = typeof headers["apns-id"] === "string" ? headers["apns-id"] : null;
        });
        request.on("data", (chunk: string) => {
          if (responseBody.length < 1024)
            responseBody += chunk.slice(0, 1024 - responseBody.length);
        });
        request.on("end", () => {
          if (status === undefined) return finish(new Error("APNs returned no response status."));
          finish({ status, reason: apnsReason(responseBody), apnsId });
        });
        request.on("error", finish);
        request.on("aborted", () => finish(new Error("APNs closed the request.")));
        request.end(payload);
      } catch {
        finish(new Error("Could not start the APNs request."));
      }
    });
  };
}
