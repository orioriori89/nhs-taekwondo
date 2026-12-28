// Netlify Function: creates a GBP Stripe Checkout Session for:
// - category: "lesson"    -> single (£11) or pack4 (£38)
// - category: "grading"   -> active grading event fee (default £14)
// - category: "equipment" -> item price from catalog * quantity

const Stripe = require("stripe");

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

const DEFAULT_EQUIPMENT_PRICES = {
  basic_dobok: { name: "Basic Dobok", pricePounds: 25 },
  lite_dobok: { name: "Lite Dobok", pricePounds: 35 },
  fighter_dobok: { name: "Fighter Dobok", pricePounds: 45 },
  helmet: { name: "Helmet", pricePounds: 25 },
  shin_guard: { name: "Shin Guard", pricePounds: 22 },
  forearm_guard: { name: "Forearm Guard", pricePounds: 22 },
  body_protector: { name: "Body Protector", pricePounds: 30 },
  paddle: { name: "Paddle", pricePounds: 22 }
};

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: CORS_HEADERS, body: "" };
  }

  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: "Method not allowed" })
    };
  }

  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: "STRIPE_SECRET_KEY is not configured in Netlify" })
    };
  }

  try {
    const stripe = new Stripe(secretKey);
    const body = JSON.parse(event.body || "{}");
    const category = String(body.category || "").trim();
    const studentId = String(body.studentId || "").trim();
    const studentName = String(body.studentName || "").trim();
    const fallbackBase = "https://nhs-taekwondo.netlify.app";
    const returnUrl = String(body.returnUrl || fallbackBase).trim();

    let productName = "NHS Taekwondo Club Payment";
    let unitAmountPence = 0;
    const metadata = {
      category,
      studentId,
      studentName
    };
const studentUid = String(body.studentUid || "").trim();
    const metadata = {
      category,
      studentId,
      studentUid,
      studentName
    };
   if (category === "lesson") {
      const LESSON_PACKS = {
        single: {
          pounds: 11,
          credits: 1,
          name: "NHS Taekwondo — Single Lesson Credit (1 Credit)"
        },
        pack4: {
          pounds: 38,
          credits: 4,
          name: "NHS Taekwondo — 4-Class Lesson Pack (4 Credits)"
        },
        pack7: {
          pounds: 62, // update this number if you want a different 7-class price
          credits: 7,
          name: "NHS Taekwondo — 7-Class Lesson Pack (7 Credits)"
        }
      };

      const pkgKey = String(body.packageKey || "single").trim();
      const pkg = LESSON_PACKS[pkgKey];
      if (!pkg) {
        return {
          statusCode: 400,
          headers: CORS_HEADERS,
          body: JSON.stringify({ error: "Invalid lesson package" })
        };
      }

      productName = pkg.name;
      unitAmountPence = Math.round(pkg.pounds * 100);
      metadata.packageKey = pkgKey;
      metadata.credits = String(pkg.credits);
    }
    } else if (category === "grading") {
      const feePounds = Number(body.feePounds || 14);
      if (!(feePounds > 0)) {
        return {
          statusCode: 400,
          headers: CORS_HEADERS,
          body: JSON.stringify({ error: "Invalid grading fee" })
        };
      }
      const eventTitle = String(body.eventTitle || "Club Belt Grading").trim();
      const targetBelt = String(body.targetBelt || "").trim();
      productName = `${eventTitle}${targetBelt ? ` (${targetBelt})` : ""}`;
      unitAmountPence = Math.round(feePounds * 100);
      metadata.registrationId = String(body.registrationId || "");
      metadata.eventId = String(body.eventId || "");
      metadata.eventTitle = eventTitle;
      metadata.currentBelt = String(body.currentBelt || "");
      metadata.targetBelt = targetBelt;
      metadata.photoConsent = String(body.photoConsent || "Consent to share, ask permission first");
    } else if (category === "equipment") {
      const itemId = String(body.itemId || "").trim();
      const size = String(body.size || "").trim();
      const qty = Math.max(1, parseInt(body.quantity || "1", 10));
      const catalogItem = DEFAULT_EQUIPMENT_PRICES[itemId];
      if (!catalogItem || !size) {
        return {
          statusCode: 400,
          headers: CORS_HEADERS,
          body: JSON.stringify({ error: "Invalid equipment item or size" })
        };
      }
      productName = `${catalogItem.name} — Size ${size}`;
      unitAmountPence = Math.round(Number(catalogItem.pricePounds) * 100);
      metadata.itemId = itemId;
      metadata.itemName = catalogItem.name;
      metadata.size = size;
      metadata.quantity = String(qty);

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: "gbp",
              unit_amount: unitAmountPence,
              product_data: { name: productName }
            },
            quantity: qty
          }
        ],
        metadata,
        success_url: `${returnUrl}?stripe_status=success&category=${encodeURIComponent(category)}`,
        cancel_url: `${returnUrl}?stripe_status=cancelled&category=${encodeURIComponent(category)}`
      });

      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({ id: session.id, url: session.url })
      };
    } else {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: "Unsupported payment category" })
      };
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: "gbp",
            unit_amount: unitAmountPence,
            product_data: { name: productName }
          },
          quantity: 1
        }
      ],
      metadata,
      success_url: `${returnUrl}?stripe_status=success&category=${encodeURIComponent(category)}`,
      cancel_url: `${returnUrl}?stripe_status=cancelled&category=${encodeURIComponent(category)}`
    });

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({ id: session.id, url: session.url })
    };
  } catch (err) {
    console.error("Stripe checkout error:", err);
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: err.message || "Failed to create Stripe checkout session" })
    };
  }
};
