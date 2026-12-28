// Netlify Function: verifies Stripe webhook signatures and writes completed
// checkout sessions directly to scoped Firestore subcollections using firebase-admin.

const Stripe = require("stripe");
const admin = require("firebase-admin");

const CLUB_ID = "nhs_taekwondo";



function getDb() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) {
      throw new Error("FIREBASE_SERVICE_ACCOUNT is not configured in Netlify");
    }
    const serviceAccount = JSON.parse(raw);
    if (typeof serviceAccount.private_key === "string") {
      serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
    }
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
  }
  return admin.firestore();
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
      const clubRef = db.collection("clubs").doc(CLUB_ID);
      const eventRef = clubRef.collection("processedStripeEvents").doc(eventId);

      // Idempotency guard: ignore duplicate deliveries of the same Stripe event
      const existingEvent = await eventRef.get();
      if (existingEvent.exists) {
        return { statusCode: 200, body: JSON.stringify({ received: true, duplicate: true }) };
      }

      const category = String(meta.category || "").trim();
      const studentId = String(meta.studentId || "").trim();
      const studentUid = String(meta.studentUid || "").trim();
      const studentName = String(meta.studentName || "").trim();
      const paymentId = `STR-${eventId.slice(-6)}`;

      const clubSnap = await clubRef.get();
      const clubData = clubSnap.exists ? clubSnap.data() : {};
      const singlePrice = Number(clubData.settings?.singlePrice || 11);

      const batch = db.batch();
      batch.set(eventRef, {
        eventId,
        type: stripeEvent.type,
        category,
        studentUid,
        processedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      if (category === "lesson") {
        const creditsToAdd = Math.max(0, parseInt(meta.credits || "1", 10));
        const desc =
          meta.packageKey === "pack7"
            ? `7-Class Pack (£${amountPounds})`
            : meta.packageKey === "pack4"
              ? `4-Class Pack (£${amountPounds})`
              : `Single Class (£${amountPounds})`;

        if (studentUid) {
          const stuRef = clubRef.collection("students").doc(studentUid);
          const stuSnap = await stuRef.get();
          if (stuSnap.exists) {
            const stu = stuSnap.data();
            let owed = Number(stu.owed || 0);
            let credits = Number(stu.credits || 0);
            let rem = creditsToAdd;

            while (rem > 0 && owed >= singlePrice) {
              owed -= singlePrice;
              rem -= 1;
            }
            credits += rem;

            batch.set(stuRef, { owed, credits }, { merge: true });
          }
        }

        const payRef = clubRef.collection("payments").doc(paymentId);
        batch.set(payRef, {
          id: paymentId,
          studentId,
          studentUid,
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
        const regId = String(meta.registrationId || `GREG-${eventId.slice(-5)}`).trim();
        const regRef = clubRef.collection("gradingRegistrations").doc(regId);
        const regSnap = await regRef.get();

        if (regSnap.exists) {
          batch.set(regRef, { status: "paid_verified", studentUid }, { merge: true });
        } else {
          batch.set(regRef, {
            id: regId,
            eventId: meta.eventId || "",
            eventTitle: meta.eventTitle || "Club Belt Grading",
            studentId,
            studentUid,
            studentName: studentName || studentId,
            currentBelt: meta.currentBelt || "White",
            targetBelt: meta.targetBelt || "Belt Grading",
            requests: "",
            photoConsent: meta.photoConsent || "Consent to share, ask permission first",
            amount: amountPounds,
            status: "paid_verified",
            createdAt: todayISO()
          });
        }

        const payRef = clubRef.collection("payments").doc(paymentId);
        batch.set(payRef, {
          id: paymentId,
          studentId,
          studentUid,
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
        const itemId = String(meta.itemId || "").trim();
        const size = String(meta.size || "").trim();
        const qty = Math.max(1, parseInt(meta.quantity || "1", 10));
        const itemName = String(meta.itemName || itemId).trim();
        const orderId = `ORD-${eventId.slice(-5)}`;

        if (itemId && size) {
          const itemRef = clubRef.collection("equipmentCatalog").doc(itemId);
          const itemSnap = await itemRef.get();
          if (itemSnap.exists) {
            const currentStock = Number(itemSnap.data()?.stockBySize?.[size] ?? 0);
            batch.set(
              itemRef,
              {
                stockBySize: {
                  [size]: Math.max(0, currentStock - qty)
                }
              },
              { merge: true }
            );
          }
        }

        const orderRef = clubRef.collection("equipmentOrders").doc(orderId);
        batch.set(orderRef, {
          id: orderId,
          studentId,
          studentUid,
          studentName: studentName || studentId,
          itemId,
          itemName,
          size,
          amount: amountPounds,
          status: "paid_verified",
          date: todayISO()
        });

        const payRef = clubRef.collection("payments").doc(paymentId);
        batch.set(payRef, {
          id: paymentId,
          studentId,
          studentUid,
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

      await batch.commit();
  } catch (err) {
      console.error("Failed updating Firestore from webhook:", err);
      return {
        statusCode: 500,
        body: `Failed updating club state: ${err.message}`
      };
    }
  }

  return { statusCode: 200, body: JSON.stringify({ received: true }) };
};
