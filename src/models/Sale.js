const mongoose = require("mongoose");

const saleArticleSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    productName: {
      type: String,
      required: true,
      trim: true,
    },
    reference: {
      type: String,
      required: true,
      trim: true,
    },
    unitPrice: {
      type: Number,
      required: true,
      min: 0,
    },
    quantity: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "La quantité doit être un nombre entier.",
      },
    },
    subtotal: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false }
);

const saleSchema = new mongoose.Schema(
  {
    client: {
      type: String,
      required: true,
      trim: true,
      default: "guest",
      maxlength: 120,
    },
    articles: {
      type: [saleArticleSchema],
      required: true,
      validate: {
        validator: (articles) => articles.length === 1,
        message: "Une vente doit contenir exactement un article.",
      },
    },
    paymentMethod: {
      type: String,
      enum: ["cash", "card", "mobile-money", "transfer"],
      required: true,
    },
    status: {
      type: String,
      enum: ["paid", "pending"],
      required: true,
    },
    total: {
      type: Number,
      required: true,
      min: 0,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Sale", saleSchema);
