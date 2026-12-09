const express = require("express");
const mongoose = require("mongoose");

const Product = require("../models/Product");
const Sale = require("../models/Sale");
const StockMovement = require("../models/StockMovement");
const { authenticate } = require("../middleware/auth.middleware");

const router = express.Router();
const paymentMethods = ["cash", "card", "mobile-money", "transfer"];
const saleStatuses = ["paid", "pending"];

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

router.use(authenticate);

function validateClient(client) {
  if (
    typeof client !== "string" ||
    !client.trim() ||
    client.trim().length > 120
  ) {
    throw new RequestError(400, "Le client indiqué est invalide.");
  }

  return client.trim();
}

function validateBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new RequestError(400, "Le corps de la requête est invalide.");
  }

  return body;
}

function validateEnum(value, allowedValues, message) {
  if (typeof value !== "string" || !allowedValues.includes(value)) {
    throw new RequestError(400, message);
  }

  return value;
}

function getCreatedAtFilter(query) {
  const filter = {};
  const range = {};

  for (const [field, operator] of [
    ["startDate", "$gte"],
    ["endDate", "$lt"],
  ]) {
    const value = query[field];

    if (value === undefined) {
      continue;
    }

    if (
      typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(value)
    ) {
      throw new RequestError(400, `${field} doit être au format YYYY-MM-DD.`);
    }

    const date = new Date(`${value}T00:00:00.000Z`);

    if (
      Number.isNaN(date.getTime()) ||
      date.toISOString().slice(0, 10) !== value
    ) {
      throw new RequestError(400, `${field} n'est pas une date valide.`);
    }

    if (field === "endDate") {
      date.setUTCDate(date.getUTCDate() + 1);
    }

    range[operator] = date;
  }

  if (
    range.$gte &&
    range.$lt &&
    range.$gte.getTime() >= range.$lt.getTime()
  ) {
    throw new RequestError(
      400,
      "startDate doit être antérieure ou égale à endDate."
    );
  }

  if (Object.keys(range).length > 0) {
    filter.createdAt = range;
  }

  return filter;
}

function validateArticles(articles) {
  if (!Array.isArray(articles) || articles.length === 0) {
    throw new RequestError(400, "La vente doit contenir au moins un article.");
  }

  for (const article of articles) {
    if (
      !article ||
      typeof article !== "object" ||
      !mongoose.isValidObjectId(article.productId) ||
      !Number.isSafeInteger(article.quantity) ||
      article.quantity < 1
    ) {
      throw new RequestError(400, "Les articles de la vente sont invalides.");
    }
  }

  return articles.map(({ productId, quantity }) => ({
    productId: productId.toString(),
    quantity,
  }));
}

function calculateTotal(articles) {
  return articles.reduce(
    (total, article) => total + article.subtotal,
    0
  );
}

async function buildSaleArticles(articles, previousArticles, session) {
  const productIds = articles.map((article) => article.productId);
  const products = await Product.find({ _id: { $in: productIds } }).session(session);
  const productsById = new Map(
    products.map((product) => [product._id.toString(), product])
  );
  const previousById = new Map(
    previousArticles.map((article) => [
      article.productId.toString(),
      article,
    ])
  );

  return articles.map(({ productId, quantity }) => {
    const product = productsById.get(productId);

    if (!product) {
      throw new RequestError(404, "Un produit de la vente est introuvable.");
    }

    const previousArticle = previousById.get(productId);
    const unitPrice = previousArticle?.unitPrice ?? product.sellingPrice;
    const productName = previousArticle?.productName ?? product.name;
    const reference = previousArticle?.reference ?? product.reference;

    return {
      productId: product._id,
      productName,
      reference,
      unitPrice,
      quantity,
      subtotal: unitPrice * quantity,
    };
  });
}

async function adjustStock(
  productId,
  difference,
  userId,
  saleId,
  action,
  session
) {
  if (difference === 0) {
    return;
  }

  const adjustment = -difference;
  const filter = { _id: productId };

  if (adjustment < 0) {
    filter.quantity = { $gte: -adjustment };
  }

  const product = await Product.findOneAndUpdate(
    filter,
    { $inc: { quantity: adjustment } },
    { new: true, runValidators: true, session }
  );

  if (!product) {
    const exists = await Product.exists({ _id: productId }).session(session);
    throw new RequestError(
      exists ? 409 : 404,
      exists
        ? "Stock insuffisant pour modifier cette vente."
        : "Un produit de cette vente est introuvable."
    );
  }

  await StockMovement.create(
    [
      {
        product: productId,
        type: adjustment < 0 ? "OUT" : "IN",
        quantity: Math.abs(difference),
        reason: `Vente ${saleId} ${action}`,
        user: userId,
      },
    ],
    { session }
  );
}

async function reconcileStock(
  previousArticles,
  nextArticles,
  userId,
  saleId,
  action,
  session
) {
  const previousQuantities = new Map();
  const nextQuantities = new Map();

  for (const article of previousArticles) {
    const id = article.productId.toString();
    previousQuantities.set(id, (previousQuantities.get(id) || 0) + article.quantity);
  }

  for (const article of nextArticles) {
    const id = article.productId.toString();
    nextQuantities.set(id, (nextQuantities.get(id) || 0) + article.quantity);
  }

  const productIds = new Set([
    ...previousQuantities.keys(),
    ...nextQuantities.keys(),
  ]);

  for (const productId of productIds) {
    const difference =
      (nextQuantities.get(productId) || 0) -
      (previousQuantities.get(productId) || 0);

    await adjustStock(productId, difference, userId, saleId, action, session);
  }
}

async function runTransaction(work) {
  const session = await mongoose.startSession();

  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

function handleError(res, error, fallbackMessage) {
  if (error instanceof RequestError) {
    return res.status(error.status).json({ message: error.message });
  }

  if (error.name === "ValidationError" || error.name === "CastError") {
    return res.status(400).json({ message: error.message });
  }

  console.error("Erreur ventes :", error);
  return res.status(500).json({ message: fallbackMessage });
}

// GET /api/sales
router.get("/", async (req, res) => {
  try {
    const filter = {};

    if (req.query.status !== undefined) {
      filter.status = validateEnum(
        req.query.status,
        saleStatuses,
        "Le statut de vente est invalide."
      );
    }

    if (req.query.paymentMethod !== undefined) {
      filter.paymentMethod = validateEnum(
        req.query.paymentMethod,
        paymentMethods,
        "Le moyen de paiement est invalide."
      );
    }

    const sales = await Sale.find(filter)
      .populate("createdBy", "name email role")
      .sort({ createdAt: -1 });

    return res.json(sales);
  } catch (error) {
    return handleError(res, error, "Impossible de récupérer les ventes.");
  }
});

// GET /api/sales/stats
router.get("/stats", async (req, res) => {
  try {
    const match = getCreatedAtFilter(req.query);
    const [result] = await Sale.aggregate([
      { $match: match },
      {
        $facet: {
          summary: [
            {
              $group: {
                _id: null,
                totalSales: { $sum: 1 },
                paidSales: {
                  $sum: { $cond: [{ $eq: ["$status", "paid"] }, 1, 0] },
                },
                pendingPayments: {
                  $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
                },
                revenue: {
                  $sum: {
                    $cond: [{ $eq: ["$status", "paid"] }, "$total", 0],
                  },
                },
                pendingAmount: {
                  $sum: {
                    $cond: [{ $eq: ["$status", "pending"] }, "$total", 0],
                  },
                },
              },
            },
            {
              $project: {
                _id: 0,
                totalSales: 1,
                paidSales: 1,
                pendingPayments: 1,
                revenue: 1,
                pendingAmount: 1,
                averagePaidSale: {
                  $cond: [
                    { $gt: ["$paidSales", 0] },
                    { $divide: ["$revenue", "$paidSales"] },
                    0,
                  ],
                },
              },
            },
          ],
          paymentMethods: [
            {
              $group: {
                _id: "$paymentMethod",
                totalSales: { $sum: 1 },
                paidSales: {
                  $sum: { $cond: [{ $eq: ["$status", "paid"] }, 1, 0] },
                },
                pendingPayments: {
                  $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
                },
                revenue: {
                  $sum: {
                    $cond: [{ $eq: ["$status", "paid"] }, "$total", 0],
                  },
                },
                pendingAmount: {
                  $sum: {
                    $cond: [{ $eq: ["$status", "pending"] }, "$total", 0],
                  },
                },
              },
            },
            { $sort: { _id: 1 } },
            {
              $project: {
                _id: 0,
                paymentMethod: "$_id",
                totalSales: 1,
                paidSales: 1,
                pendingPayments: 1,
                revenue: 1,
                pendingAmount: 1,
              },
            },
          ],
        },
      },
    ]);

    return res.json({
      ...(result.summary[0] || {
        totalSales: 0,
        paidSales: 0,
        pendingPayments: 0,
        revenue: 0,
        pendingAmount: 0,
        averagePaidSale: 0,
      }),
      paymentMethods: result.paymentMethods,
    });
  } catch (error) {
    return handleError(res, error, "Impossible de récupérer les statistiques des ventes.");
  }
});

// GET /api/sales/:id
router.get("/:id", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Identifiant de vente invalide." });
    }

    const sale = await Sale.findById(req.params.id).populate(
      "createdBy",
      "name email role"
    );

    if (!sale) {
      return res.status(404).json({ message: "Vente introuvable." });
    }

    return res.json(sale);
  } catch (error) {
    return handleError(res, error, "Impossible de récupérer la vente.");
  }
});

// POST /api/sales
router.post("/", async (req, res) => {
  try {
    const body = validateBody(req.body);
    const client =
      body.client === undefined ? "guest" : validateClient(body.client);
    const articles = validateArticles(body.articles);
    const paymentMethod =
      body.paymentMethod === undefined
        ? "cash"
        : validateEnum(
            body.paymentMethod,
            paymentMethods,
            "Le moyen de paiement est invalide."
          );
    const status =
      body.status === undefined
        ? "paid"
        : validateEnum(
            body.status,
            saleStatuses,
            "Le statut de vente est invalide."
          );

    const sales = await runTransaction(async (session) => {
      const createdSales = [];

      for (const article of articles) {
        const saleArticles = await buildSaleArticles([article], [], session);
        const createdSale = new Sale({
          client,
          articles: saleArticles,
          paymentMethod,
          status,
          total: calculateTotal(saleArticles),
          createdBy: req.user.id,
        });

        await reconcileStock(
          [],
          saleArticles,
          req.user.id,
          createdSale._id,
          "créée",
          session
        );
        await createdSale.save({ session });
        createdSales.push(createdSale);
      }

      return createdSales;
    });

    await Promise.all(
      sales.map((sale) => sale.populate("createdBy", "name role"))
    );
    return res.status(201).json(sales);
  } catch (error) {
    return handleError(res, error, "Impossible de créer la vente.");
  }
});

// PATCH /api/sales/:id
router.patch("/:id", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Identifiant de vente invalide." });
    }

    const updates = validateBody(req.body);
    const allowedFields = ["client", "articles", "paymentMethod", "status"];
    const hasUpdates = allowedFields.some((field) => updates[field] !== undefined);

    if (!hasUpdates) {
      return res.status(400).json({ message: "Aucune donnée à modifier." });
    }

    const sale = await runTransaction(async (session) => {
      const currentSale = await Sale.findById(req.params.id).session(session);

      if (!currentSale) {
        throw new RequestError(404, "Vente introuvable.");
      }

      const nextClient =
        updates.client === undefined
          ? currentSale.client
          : validateClient(updates.client);
      const nextPaymentMethod =
        updates.paymentMethod === undefined
          ? currentSale.paymentMethod
          : validateEnum(
              updates.paymentMethod,
              paymentMethods,
              "Le moyen de paiement est invalide."
            );
      const nextStatus =
        updates.status === undefined
          ? currentSale.status
          : validateEnum(
              updates.status,
              saleStatuses,
              "Le statut de vente est invalide."
            );
      let nextArticles = currentSale.articles;

      if (updates.articles !== undefined) {
        const validatedArticles = validateArticles(updates.articles);

        if (validatedArticles.length !== 1) {
          throw new RequestError(
            400,
            "Une vente ne peut contenir qu'un seul article."
          );
        }

        nextArticles = await buildSaleArticles(
          validatedArticles,
          currentSale.articles,
          session
        );
      }

      await reconcileStock(
        currentSale.articles,
        nextArticles,
        req.user.id,
        currentSale._id,
        "modifiée",
        session
      );

      currentSale.client = nextClient;
      currentSale.articles = nextArticles;
      currentSale.paymentMethod = nextPaymentMethod;
      currentSale.status = nextStatus;
      currentSale.total = calculateTotal(nextArticles);
      await currentSale.save({ session });
      return currentSale;
    });

    await sale.populate("createdBy", "name email role");
    return res.json(sale);
  } catch (error) {
    return handleError(res, error, "Impossible de modifier la vente.");
  }
});

// DELETE /api/sales/:id
router.delete("/:id", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Identifiant de vente invalide." });
    }

    await runTransaction(async (session) => {
      const sale = await Sale.findById(req.params.id).session(session);

      if (!sale) {
        throw new RequestError(404, "Vente introuvable.");
      }

      await reconcileStock(
        sale.articles,
        [],
        req.user.id,
        sale._id,
        "supprimée",
        session
      );
      await sale.deleteOne({ session });
    });

    return res.json({ message: "Vente supprimée et stock restitué." });
  } catch (error) {
    return handleError(res, error, "Impossible de supprimer la vente.");
  }
});

module.exports = router;
