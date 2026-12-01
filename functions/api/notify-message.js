
function base64url(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";

  bytes.forEach(byte => {
    binary += String.fromCharCode(byte);
  });

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function getFirebaseAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);

  const header = base64url(JSON.stringify({
    alg: "RS256",
    typ: "JWT"
  }));

  const claims = base64url(JSON.stringify({
    iss: env.FIREBASE_CLIENT_EMAIL,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  }));

  const unsignedToken = header + "." + claims;

  const pem = env.FIREBASE_PRIVATE_KEY
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");

  const keyBytes = Uint8Array.from(
    atob(pem),
    character => character.charCodeAt(0)
  );

  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    keyBytes,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256"
    },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(unsignedToken)
  );

  const jwt = unsignedToken + "." +
    btoa(String.fromCharCode(...new Uint8Array(signature)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");

  const response = await fetch(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt
      })
    }
  );

  const result = await response.json();

  if (!response.ok) {
    throw new Error(
      result.error_description || "Firebase authentication failed."
    );
  }

  return result.access_token;
}

export async function onRequestPost({ request, env }) {
  try {
    const authorization = request.headers.get("Authorization");

    if (!authorization || !authorization.startsWith("Bearer ")) {
      return Response.json(
        { error: "Authentication required." },
        { status: 401 }
      );
    }

    const userToken = authorization.slice(7);

    // Verify the logged-in Supabase user.
    const authResponse = await fetch(
      env.SUPABASE_URL + "/auth/v1/user",
      {
        headers: {
          apikey: env.SUPABASE_ANON_KEY,
          Authorization: "Bearer " + userToken
        }
      }
    );

    if (!authResponse.ok) {
      return Response.json(
        { error: "Invalid login session." },
        { status: 401 }
      );
    }

    const user = await authResponse.json();

    const body = await request.json();
    const conversationId = body.conversation_id;
    const messageId = body.message_id;

    if (!conversationId || !messageId) {
      return Response.json(
        { error: "Missing message or conversation ID." },
        { status: 400 }
      );
    }

    const headers = {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY
    };

    const base = env.SUPABASE_URL + "/rest/v1/";

    // Confirm that this message belongs to the logged-in sender.
    const messageResponse = await fetch(
      base + "orvex_chat_messages?id=eq." +
      encodeURIComponent(messageId) +
      "&conversation_id=eq." +
      encodeURIComponent(conversationId) +
      "&sender_id=eq." +
      encodeURIComponent(user.id) +
      "&select=id,content,message_type",
      { headers }
    );

    const messages = await messageResponse.json();

    if (!messageResponse.ok || !messages.length) {
      return Response.json(
        { error: "Message not found or sender not authorized." },
        { status: 403 }
      );
    }

    // Find everyone in the conversation except the sender.
    const participantsResponse = await fetch(
      base + "orvex_chat_participants?conversation_id=eq." +
      encodeURIComponent(conversationId) +
      "&select=user_id",
      { headers }
    );

    const participants = await participantsResponse.json();

    if (!participantsResponse.ok) {
      throw new Error("Could not load conversation participants.");
    }

    if (!participants.some(p => p.user_id === user.id)) {
      return Response.json(
        { error: "You are not a member of this conversation." },
        { status: 403 }
      );
    }

    const recipientIds = participants
      .map(p => p.user_id)
      .filter(id => id !== user.id);

    if (!recipientIds.length) {
      return Response.json({ sent: 0 });
    }

    // Retrieve recipients' registered Firebase tokens.
    const tokensResponse = await fetch(
      base + "orvex_chat_push_subscriptions?user_id=in.(" +
      recipientIds.map(encodeURIComponent).join(",") +
      ")&select=user_id,endpoint",
      { headers }
    );

    const subscriptions = await tokensResponse.json();

    if (!tokensResponse.ok) {
      throw new Error("Could not load notification devices.");
    }

    if (!subscriptions.length) {
      return Response.json({
        sent: 0,
        message: "Recipients have not enabled notifications."
      });
    }

    const accessToken = await getFirebaseAccessToken(env);

    const content = messages[0].content || "Sent you a message.";

    const notificationBody =
      messages[0].message_type === "text"
        ? content.slice(0, 120)
        : "Sent you a " + (messages[0].message_type || "message") + ".";

    // Get sender's display name.
    const profileResponse = await fetch(
      base + "orvex_chat_profiles?id=eq." +
      encodeURIComponent(user.id) +
      "&select=display_name,username",
      { headers }
    );

    const profiles = await profileResponse.json();

    const senderName =
      profiles?.[0]?.display_name ||
      profiles?.[0]?.username ||
      "ORVEX User";

    const results = await Promise.allSettled(
      subscriptions.map(async subscription => {
        const response = await fetch(
          "https://fcm.googleapis.com/v1/projects/" +
          encodeURIComponent(env.FIREBASE_PROJECT_ID) +
          "/messages:send",
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + accessToken,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              message: {
                token: subscription.endpoint,
                notification: {
                  title: senderName,
                  body: notificationBody
                },
                data: {
                  title: senderName,
                  body: notificationBody,
                  url: "/",
                  tag: "orvex-" + messageId
                },
                webpush: {
                  notification: {
                    title: senderName,
                    body: notificationBody,
                    icon: "/icons/icon-192.png"
                  },
                  fcmOptions: {
                    link: "/"
                  }
                }
              }
            })
          }
        );

        const result = await response.json();

        if (!response.ok) {
          throw new Error(
            result.error?.message || "Firebase notification failed."
          );
        }

        return result;
      })
    );

    const sent = results.filter(
      result => result.status === "fulfilled"
    ).length;

    return Response.json({
      success: true,
      sent,
      failed: results.length - sent
    });

  } catch (error) {
    return Response.json(
      { error: error.message || "Notification failed." },
      { status: 500 }
    );
  }
}
    
