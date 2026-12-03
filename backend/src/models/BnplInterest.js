import mongoose from 'mongoose';

// Customers who tapped "Notify me" on the BNPL (Shop & Pay Later) coming-soon page.
// Deliberately stores NO PAN / KYC data — only who wants to be told at launch.
const bnplInterestSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    name: { type: String, trim: true },
    phone: { type: String, trim: true },
    notifiedAt: { type: Date, default: null }, // set when the launch notification is sent
  },
  { timestamps: true }
);

const BnplInterest = mongoose.model('BnplInterest', bnplInterestSchema);
export default BnplInterest;
