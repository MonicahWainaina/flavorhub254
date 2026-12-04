import { NextResponse } from "next/server";
import OpenAI from "openai";
import sanitizeHtml from "sanitize-html";
import { validateRecipeJSON } from "@/lib/validateRecipe";
import { Redis } from "@upstash/redis";
import { db } from "@/lib/firebase";
import { collection, addDoc, serverTimestamp } from "firebase/firestore";
import { cookies } from "next/headers";
import { randomUUID } from "crypto";

// --- OpenAI setup ---
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const MODEL = "gpt-6-luna";

// --- CORS setup ---
const ALLOWED_ORIGINS = [
  "http://localhost:3000",
  "https://flavorhub254.com",
  "https://flavorhub254.vercel.app",
  "https://flavorhub254-git-feature-homepage-monicahwainainas-projects.vercel.app",
];

function withCORS(response, origin) {
  if (ALLOWED_ORIGINS.includes(origin)) {
    response.headers.set("Access-Control-Allow-Origin", origin);
  }

  response.headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  response.headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  return response;
}

export async function OPTIONS(req) {
  const origin = req.headers.get("origin") || "";

  return withCORS(new NextResponse(null, { status: 204 }), origin);
}
// --- End CORS setup ---

// --- Analytics/logging helper ---
async function logFlavorbotEvent({
  userType,
  uid,
  promptType,
  prompt,
  blocked,
  ip,
}) {
  try {
    await addDoc(collection(db, "flavorbot_logs"), {
      timestamp: serverTimestamp(),
      userType,
      uid: uid || null,
      promptType,
      prompt,
      blocked,
      ip: ip || null,
    });
  } catch (e) {
    // Logging should never break the API
    console.error("Failed to log flavorbot event:", e);
  }
}

// --- Rate limiting setup ---
const LIMITS = {
  guest: 5,
  free: 20,
  premium: 100,
};

const RATE_LIMIT_WINDOW = 24 * 60 * 60; // 24 hours

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

function getClientIp(req) {
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown"
  );
}
// --- End rate limiting setup ---

// --- Conversation helper ---
function getConversationMessages(messages, latestPrompt) {
  if (Array.isArray(messages) && messages.length > 0) {
    return messages
      .filter(
        (message) =>
          ["user", "assistant"].includes(message.role) &&
          typeof message.content === "string"
      )
      .map((message) => ({
        role: message.role,
        content: message.content,
      }));
  }

  return [
    {
      role: "user",
      content: latestPrompt,
    },
  ];
}
// --- End conversation helper ---

export async function POST(req) {
  const origin = req.headers.get("origin") || "";
  let setCookieHeader = null;

  try {
    // Accept both { prompt, ... } and { messages, ... }
    const { prompt, messages, uid, isPremium } = await req.json();

    // Determine user type and rate limit key
    let userType = "guest";
    let key;
    let ip;
    let guestToken;

    if (uid) {
      userType = isPremium ? "premium" : "free";
      key = `flavorbot:rate:${userType}:${uid}`;
    } else {
      // --- Guest session token logic (async cookies) ---
      const cookieStore = await cookies();

      guestToken = cookieStore.get("flavorhub_guest")?.value;

      if (!guestToken) {
        guestToken = randomUUID();

        setCookieHeader = `flavorhub_guest=${guestToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`;
      }

      ip = getClientIp(req);

      key = `flavorbot:rate:guest:${guestToken}:${ip}`;
      // --- End guest session token logic ---
    }

    const limit = LIMITS[userType];

    // Rate limiting logic
    const current = await redis.incr(key);

    if (current === 1) {
      await redis.expire(key, RATE_LIMIT_WINDOW);
    }

    if (current > limit) {
      await logFlavorbotEvent({
        userType,
        uid,
        promptType: "rate-limit",
        prompt:
          prompt || (messages && messages[messages.length - 1]?.content) || "",
        blocked: true,
        ip: ip || null,
      });

      let errorMsg;

      if (userType === "guest") {
        errorMsg =
          "You’ve reached the daily limit for guests. Please log in or sign up for more access!";
      } else if (userType === "free") {
        errorMsg =
          "You’ve reached your daily free limit. Upgrade to Premium for unlimited access!";
      } else {
        errorMsg =
          "You’ve reached your daily premium limit. Please try again tomorrow!";
      }

      const res = withCORS(
        NextResponse.json({ error: errorMsg }, { status: 429 }),
        origin
      );

      if (setCookieHeader) {
        res.headers.set("Set-Cookie", setCookieHeader);
      }

      return res;
    }

    // Get the latest user prompt
    const latestPrompt =
      prompt || (messages && messages[messages.length - 1]?.content) || "";

    // Handle greetings/intros
    const greetings = [
      "hi",
      "hello",
      "hey",
      "who are you",
      "what can you do",
      "help",
      "about you",
    ];

    if (
      typeof latestPrompt === "string" &&
      greetings.includes(latestPrompt.trim().toLowerCase())
    ) {
      await logFlavorbotEvent({
        userType,
        uid,
        promptType: "greeting",
        prompt: latestPrompt,
        blocked: false,
        ip: ip || null,
      });

      const res = withCORS(
        NextResponse.json({
          role: "assistant",
          content:
            "Hi! I’m FlavorBot — your smart kitchen companion at flavorhub254.com. I can help you find recipes, answer cooking questions, and share tips on ingredients and nutrition. What’s cooking in your mind today?",
        }),
        origin
      );

      if (setCookieHeader) {
        res.headers.set("Set-Cookie", setCookieHeader);
      }

      return res;
    }

    // Prepare conversation history for the Responses API
    const conversationMessages = getConversationMessages(
      messages,
      latestPrompt
    );

    // Step 1: Classify whether the prompt is food-related
    const classification = await openai.responses.create({
      model: MODEL,
      instructions:
        "You are a food-topic classifier. Only output 'yes' or 'no'. Answer 'yes' if the question is about food, cooking, recipes, nutrition, ingredients, or anything related to eating or preparing food. Otherwise, answer 'no'. Do not explain your answer.",
      input: `Is this about food, cooking, recipes, nutrition, or ingredients? "${latestPrompt}"`,
      max_output_tokens: 20,
    });

    const classificationText = (classification.output_text || "")
      .trim()
      .toLowerCase();

    const isFoodRelated = classificationText.startsWith("yes");

    if (!isFoodRelated) {
      await logFlavorbotEvent({
        userType,
        uid,
        promptType: "off-topic",
        prompt: latestPrompt,
        blocked: true,
        ip: ip || null,
      });

      const res = withCORS(
        NextResponse.json({
          role: "assistant",
          content:
            "I'm only equipped to help you with recipes, food, nutrition, and cooking questions. Try asking me something in those areas!",
        }),
        origin
      );

      if (setCookieHeader) {
        res.headers.set("Set-Cookie", setCookieHeader);
      }

      return res;
    }

    // Step 2: Classify message for recipe mode
    const recipeTriggers = [
      /^(give me|show me|i want|can i get|how do i make|recipe for|how to make|make|prepare|bake)\b.*recipe?/i,
      /\b(recipe|ingredients|steps)\b.*\?/i,
    ];

    const isRecipe = recipeTriggers.some((regex) =>
      regex.test(latestPrompt)
    );

    // Step 3: Recipe Mode
    if (isRecipe) {
      const response = await openai.responses.create({
        model: MODEL,
        instructions: `You are FlavorBot — FlavorHUB254’s Smart Cooking Assistant.

If the user asks for a recipe, respond ONLY with valid JSON that matches the FlavorHUB254 recipe schema:

{"title":"string","ingredients":["string"],"steps":["string"]}

Requirements:
- The title must be a string.
- Ingredients must be an array of strings.
- Steps must be an array of strings.
- Do not use Markdown code fences.
- Do not add explanations or any text outside the JSON object.`,
        input: conversationMessages,
        max_output_tokens: 800,
      });

      const recipeText = response.output_text || "";

      // Try to extract JSON from the response
      const jsonMatch = recipeText.match(/\{[\s\S]*\}/);

      if (!jsonMatch) {
        await logFlavorbotEvent({
          userType,
          uid,
          promptType: "recipe",
          prompt: latestPrompt,
          blocked: true,
          ip: ip || null,
        });

        const res = withCORS(
          NextResponse.json({
            role: "assistant",
            content:
              "Oops, I couldn’t generate a proper recipe this time. Please try again.",
          }),
          origin
        );

        if (setCookieHeader) {
          res.headers.set("Set-Cookie", setCookieHeader);
        }

        return res;
      }

      const recipeJSON = jsonMatch[0];

      // Validate JSON before returning
      if (!validateRecipeJSON(recipeJSON)) {
        await logFlavorbotEvent({
          userType,
          uid,
          promptType: "recipe",
          prompt: latestPrompt,
          blocked: true,
          ip: ip || null,
        });

        const res = withCORS(
          NextResponse.json({
            role: "assistant",
            content:
              "Oops, I couldn’t generate a proper recipe this time. Please try again.",
          }),
          origin
        );

        if (setCookieHeader) {
          res.headers.set("Set-Cookie", setCookieHeader);
        }

        return res;
      }

      await logFlavorbotEvent({
        userType,
        uid,
        promptType: "recipe",
        prompt: latestPrompt,
        blocked: false,
        ip: ip || null,
      });

      const res = withCORS(
        NextResponse.json(JSON.parse(recipeJSON)),
        origin
      );

      if (setCookieHeader) {
        res.headers.set("Set-Cookie", setCookieHeader);
      }

      return res;
    }

    // Step 4: Food Q&A Mode
    const response = await openai.responses.create({
      model: MODEL,
      instructions: `You are FlavorBot — FlavorHUB254’s Smart Cooking Assistant at flavorhub254.com.

You ONLY answer food-related questions: cooking methods, substitutions, nutrition, cultural food context, and ingredients.

Answer clearly and concisely in 2–4 sentences. Be friendly and conversational.

If the prompt is not food-related, politely refuse and suggest a food-related topic.`,
      input: conversationMessages,
      max_output_tokens: 400,
    });

    // Sanitize the AI's response to remove any HTML/JS
    const clean = sanitizeHtml(response.output_text || "", {
      allowedTags: [],
      allowedAttributes: {},
    });

    await logFlavorbotEvent({
      userType,
      uid,
      promptType: "general",
      prompt: latestPrompt,
      blocked: false,
      ip: ip || null,
    });

    const res = withCORS(
      NextResponse.json({
        role: "assistant",
        content: clean,
      }),
      origin
    );

    if (setCookieHeader) {
      res.headers.set("Set-Cookie", setCookieHeader);
    }

    return res;
  } catch (error) {
    console.error("Flavorbot API error:", error);

    const res = withCORS(
      NextResponse.json(
        { error: "Internal server error." },
        { status: 500 }
      ),
      origin
    );

    if (setCookieHeader) {
      res.headers.set("Set-Cookie", setCookieHeader);
    }

    return res;
  }
}
