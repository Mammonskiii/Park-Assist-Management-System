const express = require('express');
const sql = require('mssql/msnodesqlv8');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

/* =========================
   CONFIG
========================= */
const config = {
    connectionString: 'Driver={ODBC Driver 17 for SQL Server};Server=(localdb)\\MSSQLLocalDB;Database=Parking System;Trusted_Connection=yes;'
};

async function getPool() {
    try {
        return await sql.connect(config);
    } catch (err) {
        console.error("DB Connection Error:", err);
        throw err;
    }
}

/* =========================
   TEST ROUTE
========================= */
app.get('/api/test', async (req, res) => {
    try {
        const pool = await getPool();
        const result = await pool.request().query("SELECT 1 AS test");
        res.json(result.recordset);
    } catch (err) {
        res.status(500).send(err.message);
    }
});

/* =========================
   INSERT VEHICLE
   (reuse existing plate)
========================= */
app.post('/api/vehicles', async (req, res) => {
    try {
        const pool = await getPool();

        const check = await pool.request()
            .input('plate', sql.VarChar(10), req.body.licensePlate)
            .query(`SELECT VehicleID FROM Vehicles WHERE License_plate = @plate`);

        if (check.recordset.length > 0) {
            return res.json({
                success: true,
                vehicleID: check.recordset[0].VehicleID
            });
        }

        const result = await pool.request()
            .input('plate', sql.VarChar(10), req.body.licensePlate)
            .query(`
                INSERT INTO Vehicles (License_plate) VALUES (@plate);
                SELECT SCOPE_IDENTITY() AS VehicleID;
            `);

        res.json({ success: true, vehicleID: result.recordset[0].VehicleID });

    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: err.message });
    }
});

/* =========================
   INSERT SLOT
   (reuse existing slot, reset if free)
========================= */
app.post('/api/slots', async (req, res) => {
    try {
        const pool = await getPool();

        const check = await pool.request()
            .input('slot', sql.VarChar(20), req.body.slotNumber)
            .query(`SELECT SlotID, isOccupied FROM ParkingSlots WHERE SlotNumber = @slot`);

        if (check.recordset.length > 0) {
            const existing = check.recordset[0];

            if (existing.isOccupied) {
                return res.status(400).json({ success: false, message: 'Slot is already occupied' });
            }

            // Mark slot as occupied
            await pool.request()
                .input('slot', sql.VarChar(20), req.body.slotNumber)
                .query(`UPDATE ParkingSlots SET isOccupied = 1 WHERE SlotNumber = @slot`);

            return res.json({ success: true, slotID: existing.SlotID });
        }

        // New slot — insert and mark occupied
        const result = await pool.request()
            .input('slot', sql.VarChar(20), req.body.slotNumber)
            .query(`
                INSERT INTO ParkingSlots (SlotNumber, isOccupied) VALUES (@slot, 1);
                SELECT SCOPE_IDENTITY() AS SlotID;
            `);

        res.json({ success: true, slotID: result.recordset[0].SlotID });

    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: err.message });
    }
});

/* =========================
   INSERT TRANSACTION
========================= */
app.post('/api/transactions', async (req, res) => {
    try {
        const pool = await getPool();

        const result = await pool.request()
            .input('vehicleID', sql.Int, req.body.vehicleID)
            .input('slotID', sql.Int, req.body.slotID)
            .input('amount', sql.Decimal(10, 2), req.body.totalAmount)
            .query(`
                INSERT INTO ParkingTransactions (VehicleID, SlotID, TotalAmount, [status])
                VALUES (@vehicleID, @slotID, @amount, 'Pending');
                SELECT SCOPE_IDENTITY() AS TransactionID;
            `);

        res.json({ success: true, transactionID: result.recordset[0].TransactionID });

    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: err.message });
    }
});

/* =========================
   GET PENDING TRANSACTIONS
========================= */
app.get('/api/parking-details', async (req, res) => {
    try {
        const pool = await getPool();

        const result = await pool.request().query(`
            SELECT 
                t.TransactionID,
                v.License_plate,
                s.SlotNumber,
                t.TotalAmount,
                t.[status] AS Status
            FROM dbo.ParkingTransactions t
            INNER JOIN dbo.Vehicles v ON t.VehicleID = v.VehicleID
            INNER JOIN dbo.ParkingSlots s ON t.SlotID = s.SlotID
            WHERE t.[status] = 'Pending'
            ORDER BY t.TransactionID DESC; -- <-- Added sorting here to always get the newest input first!
        `);

        res.json(result.recordset);

    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: err.message });
    }
});

/* =========================
   COMPLETE PAYMENT
   - saves to Payments table
   - marks transaction Paid
   - frees up the slot
========================= */
app.post('/api/complete-payment', async (req, res) => {
    try {
        const pool = await getPool();
        const { transactionID, paymentMethod } = req.body;

        // 1. Insert into Payments table
        await pool.request()
            .input('transactionID', sql.Int, transactionID)
            .input('method', sql.VarChar(10), paymentMethod)
            .query(`
                INSERT INTO Payments (TransactionID, PaymentMethod)
                VALUES (@transactionID, @method);
            `);

        // 2. Mark transaction as Paid and set ExitTime
        await pool.request()
            .input('transactionID', sql.Int, transactionID)
            .query(`
                UPDATE ParkingTransactions
                SET [status] = 'Paid', ExitTime = SYSDATETIME()
                WHERE TransactionID = @transactionID;
            `);

        // 3. Free up the slot
        await pool.request()
            .input('transactionID', sql.Int, transactionID)
            .query(`
                UPDATE ParkingSlots
                SET isOccupied = 0
                WHERE SlotID = (
                    SELECT SlotID FROM ParkingTransactions
                    WHERE TransactionID = @transactionID
                );
            `);

        res.json({ success: true });

    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: err.message });
    }
});

/* =========================
   START SERVER
========================= */
app.listen(3000, () => {
    console.log("Server running on http://localhost:3000");
});