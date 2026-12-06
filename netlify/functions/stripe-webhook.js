// Netlify Function: verifies Stripe webhook signatures and records completed
// checkout sessions into Firestore (clubs/nhs_taekwondo) so credits, grading
// registrations, and equipment stock stay in sync across devices.

const Stripe = require("stripe");
const { initializeApp, getApps } = require("firebase/app");
const { getFirestore, doc, getDoc, setDoc } = require("firebase/firestore");

const FIREBASE_CONFIG = {
  apiKey: "AIzaSyBcu_bb7JiqbKTz5gx7RZL-2gwS4ykh6g8",
  authDomain: "nhs-taekwondo.firebaseapp.com",
  projectId: "nhs-taekwondo",
  storageBucket: "nhs-taekwondo.firebasestorage.app",
  messagingSenderId: "970147674958",
  appId: "1:970147674958:web:34c35c5b8190327a28fc1f",
  measurementId: "G-GWXGF9FPT7"
};

function getDb() {
  const app = getApps().length ? getApps()[0] : initializeApp(FIREBASE_CONFIG);
  return getFirestore(app);
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method not allowed" };
  }

  const secretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!secretKey || !webhookSecret) {
    console.error("Missing STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET");
    return { statusCode: 500, body: "Webhook secrets not configured" };
  }

  const stripe = new Stripe(secretKey);
  const sigHeader = event.headers["stripe-signature"] || event.headers["Stripe-Signature"];
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : (event.body || "");

  let stripeEvent;
  try {
    stripeEvent = stripe.webhooks.constructEvent(rawBody, sigHeader, webhookSecret);
  } catch (err) {
    console.error("Webhook signature verification failed:", err.message);
    return { statusCode: 400, body: `Webhook Error: ${err.message}` };
  }

  if (stripeEvent.type === "checkout.session.completed") {
    const sessionObj = stripeEvent.data.object;
    const meta = sessionObj.metadata || {};
    const amountPounds = Number(sessionObj.amount_total || 0) / 100;
    const eventId = stripeEvent.id;

    try {
      const db = getDb();
      const clubRef = doc(db, "clubs", "nhs_taekwondo");
      const snap = await getDoc(clubRef);

      let state = {
        settings: { coachPin: "1234", singlePrice: 11, pack4Price: 38 },
        gradingEvents: [],
        gradingRegistrations: [],
        equipmentCatalog: {},
        equipmentOrders: [],
        students: [],
        payments: [],
        expenses: [],
        attendanceQueries: [],
        processedStripeEvents: []
      };

      if (snap.exists() && snap.data().payload) {
        state = { ...state, ...JSON.parse(snap.data().payload) };
      }

      state.processedStripeEvents = Array.isArray(state.processedStripeEvents)
        ? state.processedStripeEvents
        : [];

      // Idempotency guard: ignore duplicate deliveries of the same Stripe event
      if (state.processedStripeEvents.includes(eventId)) {
        return { statusCode: 200, body: JSON.stringify({ received: true, duplicate: true }) };
      }
      state.processedStripeEvents.push(eventId);

      const studentId = String(meta.studentId || "").trim();
      const category = String(meta.category || "").trim();
      const stu = state.students.find(s => s.id === studentId);
      const singlePrice = Number(state.settings?.singlePrice || 11);

      if (category === "lesson") {
        const creditsToAdd = Math.max(0, parseInt(meta.credits || "1", 10));
        const desc = meta.packageKey === "pack4"
          ? `4-Class Pack (£${amountPounds})`
          : `Single Class (£${amountPounds})`;

        if (stu) {
          let rem = creditsToAdd;
          while (rem > 0 && Number(stu.owed || 0) >= singlePrice) {
            stu.owed = Number(stu.owed || 0) - singlePrice;
            rem -= 1;
          }
          stu.credits = Number(stu.credits || 0) + rem;
        }

        state.payments.unshift({
          id: `STR-${eventId.slice(-6)}`,
          studentId,
          category: "lesson",
          description: desc,
          amount: amountPounds,
          credits: creditsToAdd,
          method: "Stripe",
          date: todayISO(),
          note: "Paid via Stripe Checkout",
          status: "verified"
        });
      } else if (category === "grading") {
        const regId = meta.registrationId || `GREG-${eventId.slice(-5)}`;
        const existingReg = state.gradingRegistrations.find(r => r.id === regId);
        if (existingReg) {
          existingReg.status = "paid_verified";
        } else {
          state.gradingRegistrations.unshift({
            id: regId,
            eventId: meta.eventId || "",
            eventTitle: meta.eventTitle || "Club Belt Grading",
            studentId,
            studentName: meta.studentName || (stu ? stu.name : studentId),
            currentBelt: meta.currentBelt || (stu ? stu.belt : "White"),
            targetBelt: meta.targetBelt || "Belt Grading",
            requests: "",
            photoConsent: meta.photoConsent || "Consent to share, ask permission first",
            amount: amountPounds,
            status: "paid_verified",
            createdAt: todayISO()
          });
        }

        state.payments.unshift({
          id: `STR-${eventId.slice(-6)}`,
          studentId,
          category: "grading",
          description: `${meta.eventTitle || "Grading"} (${meta.targetBelt || ""})`,
          amount: amountPounds,
          credits: 0,
          method: "Stripe",
          date: todayISO(),
          note: `Photo: ${meta.photoConsent || ""}`,
          status: "verified"
        });
      } else if (category === "equipment") {
        const itemId = meta.itemId || "";
        const size = meta.size || "";
        const qty = Math.max(1, parseInt(meta.quantity || "1", 10));
        const itemName = meta.itemName || itemId;

        if (state.equipmentCatalog?.[itemId]?.stockBySize?.[size] !== undefined) {
          state.equipmentCatalog[itemId].stockBySize[size] = Math.max(
            0,
            Number(state.equipmentCatalog[itemId].stockBySize[size]) - qty
          );
        }

        state.equipmentOrders.unshift({
          id: `ORD-${eventId.slice(-5)}`,
          studentId,
          studentName: meta.studentName || (stu ? stu.name : studentId),
          itemId,
          itemName,
          size,
          amount: amountPounds,
          status: "paid_verified",
          date: todayISO()
        });

        state.payments.unshift({
          id: `STR-${eventId.slice(-6)}`,
          studentId,
          category: "equipment",
          description: `${itemName} (Size ${size})`,
          amount: amountPounds,
          credits: 0,
          method: "Stripe",
          date: todayISO(),
          note: `Size ${size}`,
          status: "verified"
        });
      }

      await setDoc(
        clubRef,
        { payload: JSON.stringify(state), updatedAt: Date.now() },
        { merge: true }
      );
    } catch (err) {
      console.error("Failed updating Firestore from webhook:", err);
      return { statusCode: 500, body: "Failed updating club state" };
    }
  }

  return { statusCode: 200, body: JSON.stringify({ received: true }) };
};
