
const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const { rateLimit } = require("express-rate-limit");
const screenComplaint = require("../utils/complaintScreening");
const {
    sendRespondentComplaintNotification,
    sendComplainantComplaintNotification
} = require("../services/emailService");
const pool = require("../config/postgres");
const {
    requireAuth,
    requireRole
} = require("../middleware/authMiddleware");
const {uploadEvidence} = require("../middleware/evidenceUpload");
const {validateEvidenceFiles} = require("../middleware/evidenceUpload");

const {
    supabase,
    supabaseBucket
} = require("../config/supabase");

// ======================================
// GUEST COMPLAINT RATE LIMITER
// ======================================

const guestComplaintLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 5, // Maximum 5 submissions
    standardHeaders: true,
    legacyHeaders: false,

    message: {
        success: false,
        message: "Too many complaint submissions. Please try again after 15 minutes."
    }
});
// Limit repeated public tracking attempts.
const publicTrackingLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many tracking attempts. Please try again later."
    }
});

// ======================================
// EVIDENCE UPLOAD ERROR HANDLER
// ======================================

function handleEvidenceUpload(req, res, next) {
    uploadEvidence(req, res, (error) => {
        if (!error) {
            return next();
        }

        console.error("Evidence upload validation error:", error.message);

        if (error.code === "LIMIT_FILE_SIZE") {
            return res.status(400).json({
                success: false,
                message: "Each evidence file must not exceed 5 MB."
            });
        }

        if (
            error.code === "LIMIT_FILE_COUNT" ||
            error.code === "LIMIT_UNEXPECTED_FILE"
        ) {
            return res.status(400).json({
                success: false,
                message: "You can upload a maximum of 5 evidence files."
            });
        }

        return res.status(400).json({
            success: false,
            message: error.message || "Invalid evidence upload."
        });
    });
}
// ======================================
// HELPER FUNCTIONS
// ======================================

// Generate a secure public case tracking code.
function generateTrackingCode() {
    return crypto.randomBytes(32).toString("hex");
}

// Hash the tracking code before storing it in the database.
function hashTrackingCode(code) {
    return crypto.createHash("sha256").update(code).digest("hex");
}
// Safely convert JSON text into a JavaScript value.
function parseJSON(value, fallback = []) {
    if (value === null || value === undefined) {
        return fallback;
    }

    // PostgreSQL JSON/JSONB values may already be parsed
    // into JavaScript objects or arrays by the pg driver.
    if (typeof value === "object") {
        return value;
    }

    if (typeof value !== "string") {
        return fallback;
    }

    try {
        return JSON.parse(value);
    } catch (error) {
        return fallback;
    }
}

function getStatusForStage(stage) {
    const statusByStage = {
        "For Lupon Assessment": "Ready for Lupon Assessment",
        "Mediation": "Under Review",
        "Conciliation": "Under Review",
        "Arbitration": "Under Review",
        "Resolved": "Resolved",
        "Certificate to File Action": "Certificate to File Action",
        "Closed": "Closed"
    };

    return statusByStage[stage] || null;
}

// Automatically synchronize administrative status
// whenever a case progresses through its workflow.
function getAdministrativeStatusFromStage(stage) {
    const statusMap = {
        "Secretary Review": "Under Review",
        "For Lupon Assessment": "Ready for Lupon Assessment",
        "Mediation": "Under Review",
        "Conciliation": "Under Review",
        "Arbitration": "Under Review",
        "Resolved": "Resolved",
        "Certificate to File Action": "Certificate to File Action",
        "Closed": "Closed"
    };

    return statusMap[stage] || "Under Review";
}

// Convert a database row into a clean case object.
function formatCase(row) {
    return {
        id: row.id,
        caseNumber: row.case_number,
        residentId: row.resident_id,

        complainantName: row.complainant_name,
        complainantContact: row.complainant_contact,
        respondentName: row.respondent_name,
        respondentAddress: row.respondent_address,
        respondentEmail: row.respondent_email,
        disputeType: row.dispute_type,
        incidentDetails: row.incident_details,

        status: row.status,

        screeningStatus: row.screening_status,
        screeningReasons: parseJSON(row.screening_reasons),
        screeningWarnings: parseJSON(row.screening_warnings),
        screeningAnswers: parseJSON(row.screening_answers, {}),

        secretaryNotes: row.secretary_notes,
        caseStage: row.case_stage,
        arbitrationApplicable: Boolean(row.arbitration_applicable),

        caseHistory: parseJSON(row.case_history),
        caseProceedings: parseJSON(row.case_proceedings),

        resolutionOutcome: row.resolution_outcome,
        resolutionNotes: row.resolution_notes,
        resolvedAt: row.resolved_at,
        resolvedBy: row.resolved_by,

        closureNotes: row.closure_notes,
        closedAt: row.closed_at,
        closedBy: row.closed_by,

        createdAt: row.created_at,
        updatedAt: row.updated_at
    };
}


// Execute multiple database operations as one transaction.
async function withTransaction(callback) {
    const client = await pool.connect();
    // Keep track of uploaded files so they can be removed
    // if the database transaction fails.
    const uploadedStorageKeys = [];
    try {
        await client.query("BEGIN");

        const result = await callback(client);

        await client.query("COMMIT");

        return result;

    } catch (error) {
        await client.query("ROLLBACK");
        throw error;

    } finally {
        client.release();
    }
}


// ======================================
// GET ALL CASES
// ======================================

// Residents see their own cases.
// Secretaries and admins see all cases.
// Lupon members see only assigned cases.

router.get(
    "/",
    requireAuth,
    async (req, res) => {

        try {
            const user = req.session.user;

            let sql = `
                SELECT cases.*
                FROM cases
            `;

            const params = [];

            if (user.role === "resident") {
                sql += ` WHERE cases.resident_id = $1`;
                params.push(user.id);

            } else if (user.role === "lupon") {
                sql += `
                    INNER JOIN case_assignments
                    ON cases.id = case_assignments.case_id
                    WHERE case_assignments.lupon_user_id = $1
                `;
                params.push(user.id);

            } else if (
                user.role !== "secretary" &&
                user.role !== "admin"
            ) {
                return res.status(403).json({
                    success: false,
                    message: "You do not have permission to view cases."
                });
            }

            sql += ` ORDER BY cases.created_at DESC`;

            const result = await pool.query(sql, params);

            res.json({
                success: true,
                count: result.rows.length,
                cases: result.rows.map(formatCase)
            });

        } catch (error) {
            console.error("Get cases error:", error);

            res.status(500).json({
                success: false,
                message: "Unable to retrieve cases."
            });
        }
    }
);


// ======================================
// SUBMIT NEW COMPLAINT
// ======================================
// ======================================
// PUBLIC GUEST COMPLAINT SUBMISSION
// ======================================
// ======================================
// PUBLIC CASE TRACKING
// ======================================

router.post("/track", publicTrackingLimiter, async (req, res) => {
    try {
        const caseNumber = String(req.body.caseNumber || "")
            .trim()
            .toUpperCase();

        const trackingCode = String(req.body.trackingCode || "")
            .trim();

        // Basic input validation
        if (!caseNumber || !trackingCode) {
            return res.status(400).json({
                success: false,
                message: "Case number and tracking code are required."
            });
        }

        // Tracking codes generated by our system are 64 hex characters.
        if (!/^[a-f0-9]{64}$/i.test(trackingCode)) {
            return res.status(404).json({
                success: false,
                message: "Invalid case number or tracking code."
            });
        }

        // Hash the supplied code before comparing it to the stored hash.
        const submittedHash = hashTrackingCode(trackingCode);

        const result = await pool.query(
            `
            SELECT
                case_number,
                tracking_code_hash,
                status,
                case_stage,
                created_at,
                updated_at
            FROM cases
            WHERE case_number = $1
            LIMIT 1
            `,
            [caseNumber]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Invalid case number or tracking code."
            });
        }

        const storedHash = result.rows[0].tracking_code_hash;

        if (
            !storedHash ||
            !/^[a-f0-9]{64}$/i.test(storedHash) ||
            !crypto.timingSafeEqual(
                Buffer.from(submittedHash, "hex"),
                Buffer.from(storedHash, "hex")
            )
        ) {
            return res.status(404).json({
                success: false,
                message: "Invalid case number or tracking code."
            });
        }

        // Return only information safe for public viewing.
        return res.json({
            success: true,
            case: {
                caseNumber: result.rows[0].case_number,
                status: result.rows[0].status,
                caseStage: result.rows[0].case_stage,
                dateSubmitted: result.rows[0].created_at,
                lastUpdated: result.rows[0].updated_at
            }
        });

    } catch (error) {
        console.error("Public case tracking error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to track your case at this time."
        });
    }
});
router.post(
    "/guest",
    guestComplaintLimiter,
    handleEvidenceUpload,
    async (req, res) => {
        // Honeypot anti-spam check
    if (req.body.companyWebsite) {
        return res.status(400).json({
            success: false,
            message: "Invalid submission."
        });
    }
    let {
    complainantName,
    complainantContact,
    complainantEmail,
    respondentName,
    respondentAddress,
    respondentEmail,
    disputeType,
    incidentDetails,
        screeningAnswers
    } = req.body;

    // FormData sends screeningAnswers as a JSON string.
    if (typeof screeningAnswers === "string") {
        try {
            screeningAnswers = JSON.parse(screeningAnswers);
        } catch (error) {
            return res.status(400).json({
                success: false,
                message: "Invalid complaint screening information."
            });
        }
}

    // ----------------------------------
    // VALIDATE REQUIRED FIELDS
    // ----------------------------------

    if (
        typeof complainantName !== "string" ||
        typeof complainantContact !== "string" ||
        typeof respondentName !== "string" ||
        typeof disputeType !== "string" ||
        typeof incidentDetails !== "string" ||
        !screeningAnswers ||
        typeof screeningAnswers !== "object" ||
        Array.isArray(screeningAnswers)
    ) {
        return res.status(400).json({
            success: false,
            message: "Please provide all required complaint information."
        });
    }
    // ----------------------------------
    // NORMALIZE OPTIONAL FIELDS
    // ----------------------------------

    // ----------------------------------
// NORMALIZE AND VALIDATE EMAIL FIELDS
// ----------------------------------

    if (
        typeof complainantEmail !== "string" ||
        (respondentAddress != null && typeof respondentAddress !== "string") ||
        (respondentEmail != null && typeof respondentEmail !== "string")
    ) {
        return res.status(400).json({
            success: false,
            message: "Invalid email or respondent contact information."
        });
    }

    const cleanComplainantEmail = complainantEmail.trim().toLowerCase();
    const cleanRespondentAddress = (respondentAddress || "").trim();
    const cleanRespondentEmail = (respondentEmail || "").trim().toLowerCase();

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (
        !cleanComplainantEmail ||
        cleanComplainantEmail.length > 254 ||
        !emailRegex.test(cleanComplainantEmail)
    ) {
        return res.status(400).json({
            success: false,
            message: "Please provide a valid complainant email address."
        });
    }

    if (
        cleanRespondentEmail &&
        (
            cleanRespondentEmail.length > 254 ||
            !emailRegex.test(cleanRespondentEmail)
        )
    ) {
        return res.status(400).json({
            success: false,
            message: "Please provide a valid respondent email address."
        });
    }
    // ----------------------------------
    // VALIDATE TEXT LENGTHS
    // ----------------------------------

    if (
        complainantName.trim().length > 150 ||
        complainantContact.trim().length > 50 ||
        respondentName.trim().length > 150 ||
        cleanRespondentAddress.length > 500 ||
        cleanRespondentEmail.length > 254 ||
        disputeType.trim().length > 100 ||
        incidentDetails.trim().length > 10000
    ) {
        return res.status(400).json({
            success: false,
            message: "One or more fields exceed the allowed length."
        });
    }

    if (
        !complainantName.trim() ||
        !complainantContact.trim() ||
        !respondentName.trim() ||
        !disputeType.trim() ||
        !incidentDetails.trim()
    ) {
        return res.status(400).json({
            success: false,
            message: "Required fields cannot be empty."
        });
    }

    
    // ----------------------------------
    // VALIDATE SCREENING ANSWERS
    // ----------------------------------

    const requiredAnswerKeys = [
        "complainantMunicipality",
        "complainantBarangay",
        "respondentMunicipality",
        "respondentBarangay",
        "governmentParty",
        "publicOfficial",
        "penaltyThreshold",
        "privateOffendedParty",
        "realPropertyException",
        "differentMunicipalitiesException"
    ];

    const freeTextAnswerKeys = [
        "complainantMunicipality",
        "complainantBarangay",
        "respondentMunicipality",
        "respondentBarangay"
    ];

    const allowedAnswerValues = {
        governmentParty: [
            "yes",
            "no",
            "unsure"
        ],

        publicOfficial: [
            "yes",
            "no",
            "unsure"
        ],

        penaltyThreshold: [
            "yes",
            "no",
            "unsure",
            "not_applicable"
        ],

        privateOffendedParty: [
            "yes",
            "no",
            "unsure",
            "not_applicable"
        ],

        realPropertyException: [
            "yes",
            "no",
            "unsure"
        ],

        differentMunicipalitiesException: [
            "yes",
            "no",
            "unsure"
        ]
    };

    for (const key of requiredAnswerKeys) {

        const answer = screeningAnswers[key];

        if (
            typeof answer !== "string" ||
            !answer.trim() ||
            answer.length > 200
        ) {
            return res.status(400).json({
                success: false,
                message: `Invalid or missing screening answer: ${key}`
            });
        }

        if (
            !freeTextAnswerKeys.includes(key) &&
            !allowedAnswerValues[key].includes(
                answer.trim().toLowerCase()
            )
        ) {
            return res.status(400).json({
                success: false,
                message: `Invalid screening selection: ${key}`
            });
        }
    }

    // ----------------------------------
// VALIDATE EVIDENCE FILE CONTENTS
// ----------------------------------

try {
    await validateEvidenceFiles(req.files || []);
} catch (error) {
    return res.status(400).json({
        success: false,
        message: error.message
    });
}
    // ----------------------------------
    // SERVER-SIDE SCREENING
    // Never trust screening results from
    // the user's browser.
    // ----------------------------------

    const screening = screenComplaint(screeningAnswers);
    // Reject complaints excluded from ordinary KP jurisdiction.
        if (screening.category === "excluded") {
        return res.status(422).json({
            success: false,
            code: "JURISDICTION_EXCLUDED",
            message: screening.reasons.join(" "),
            screeningStatus: screening.status,
            screeningReasons: screening.reasons,
            screeningWarnings: screening.warnings
        });
    }
    const trackingCode = generateTrackingCode();
    const trackingCodeHash = hashTrackingCode(trackingCode);
    // ----------------------------------
    // SAVE TO DATABASE
    // ----------------------------------

    const client = await pool.connect();

    // Track uploaded files so we can remove them if submission fails.
    const uploadedStorageKeys = [];

    try {
        await client.query("BEGIN");

        const insertResult = await client.query(
            `
            INSERT INTO cases (
                resident_id,
                complainant_name,
                complainant_contact,
                complainant_email,
                respondent_name,
                respondent_address,
                respondent_email,
                dispute_type,
                incident_details,
                status,
                screening_status,
                screening_reasons,
                screening_warnings,
                screening_answers,
                tracking_code_hash,
                case_stage
            )
            VALUES (
                NULL,
                $1, $2, $3, $4, $5, $6, $7, $8,
                'Pending Review',
                $9, $10, $11, $12, $13,
                'Secretary Review'
            )
            RETURNING id
            `,
            [
                complainantName.trim(),
                complainantContact.trim(),
                cleanComplainantEmail,
                respondentName.trim(),
                cleanRespondentAddress || null,
                cleanRespondentEmail || null,
                disputeType.trim(),
                incidentDetails.trim(),
                screening.status,
                JSON.stringify(screening.reasons),
                JSON.stringify(screening.warnings),
                JSON.stringify(screeningAnswers),
                trackingCodeHash
            ]
        );

        const caseId = insertResult.rows[0].id;

        const caseNumber = `LR-${String(caseId).padStart(5, "0")}`;

        await client.query(
            `
            UPDATE cases
            SET case_number = $1
            WHERE id = $2
            `,
            [caseNumber, caseId]
        );

        // ----------------------------------
        // UPLOAD EVIDENCE TO SUPABASE
        // ----------------------------------

        const evidenceFiles = req.files || [];

        for (const file of evidenceFiles) {

            // Determine a safe extension from the validated MIME type.
            const extensionByMimeType = {
                "image/jpeg": "jpg",
                "image/png": "png",
                "application/pdf": "pdf"
            };

            const extension = extensionByMimeType[file.mimetype];

            if (!extension) {
                throw new Error("Unsupported evidence file type.");
            }

            // Generate a unique storage key.
            const storageKey =
                `${caseId}/${crypto.randomUUID()}.${extension}`;

            // Upload the actual file to the private Supabase bucket.
            const { error: storageError } = await supabase.storage
                .from(supabaseBucket)
                .upload(storageKey, file.buffer, {
                    contentType: file.mimetype,
                    upsert: false
                });

            if (storageError) {
                throw storageError;
            }

            // Record successful uploads for possible cleanup.
            uploadedStorageKeys.push(storageKey);

            // Sanitize the original filename for display.
            const originalFilename = file.originalname
                .replace(/\\/g, "/")
                .split("/")
                .pop()
                .replace(/[\u0000-\u001f\u007f]/g, "")
                .slice(0, 255) || "evidence";

            // Save file metadata in Neon PostgreSQL.
            await client.query(
                `INSERT INTO case_evidence (
                    case_id,
                    uploaded_by,
                    original_filename,
                    storage_key,
                    mime_type,
                    file_size,
                    uploader_type
                )
                VALUES ($1, NULL, $2, $3, $4, $5, 'guest')`,
                [
                    caseId,
                    originalFilename,
                    storageKey,
                    file.mimetype,
                    file.size
                ]
            );
        }
        await client.query("COMMIT");

        // ======================================
        // SEND RESPONDENT EMAIL NOTIFICATION
        // ======================================

        // This happens AFTER the complaint is saved.
        // Email failure must not affect complaint submission.

        
        // ======================================
        // SEND COMPLAINANT EMAIL CONFIRMATION
        // ======================================

        // The complaint is already committed.
        // Email failures must never undo the submission.

        try {
            const emailResult = await sendComplainantComplaintNotification({
                to: cleanComplainantEmail,
                complainantName: complainantName.trim(),
                caseNumber,
                trackingCode
            });

            if (emailResult.success) {
                console.log(
                    `Complainant confirmation sent for ${caseNumber}.`
                );
            } else {
                console.log(
                    `Complainant confirmation skipped for ${caseNumber}:`,
                    emailResult.reason
                );
            }

        } catch (emailError) {
            console.error(
                `Complainant confirmation failed for ${caseNumber}:`,
                emailError.message
            );
        }

        // ======================================
        // SEND RESPONDENT EMAIL NOTIFICATION
        // ======================================

        // The respondent receives the case number only.
        // Never pass the complainant's private tracking code.

        if (cleanRespondentEmail) {
            try {
                const emailResult = await sendRespondentComplaintNotification({
                    to: cleanRespondentEmail,
                    respondentName: respondentName.trim(),
                    caseNumber
                });

                if (emailResult.success) {
                    console.log(
                        `Respondent notification sent for ${caseNumber}.`
                    );
                } else {
                    console.log(
                        `Respondent notification skipped for ${caseNumber}:`,
                        emailResult.reason
                    );
                }

            } catch (emailError) {
                console.error(
                    `Respondent notification failed for ${caseNumber}:`,
                    emailError.message
                );
            }
        }


        return res.status(201).json({
            success: true,
            message: "Complaint submitted successfully.",
            caseNumber,
            trackingCode,
            screeningStatus: screening.status
        });

    } catch (error) {
    await client.query("ROLLBACK");

    // Remove any files that were uploaded before the failure.
    if (uploadedStorageKeys.length > 0) {
        const { error: cleanupError } = await supabase.storage
            .from(supabaseBucket)
            .remove(uploadedStorageKeys);

        if (cleanupError) {
            console.error(
                "Evidence cleanup failed:",
                cleanupError.message
            );
        }
    }

    console.error("Guest complaint submission error:", error);

    return res.status(500).json({
        success: false,
        message: "Failed to submit complaint."
    });
    } finally {
        client.release();
    }

});
// Only residents can submit new complaints.

router.post(
    "/",
    requireAuth,
    requireRole("resident"),
    async (req, res) => {

        try {
                const {
                complainantName,
                respondentName,
                respondentAddress,
                respondentEmail,
                disputeType,
                incidentDetails,
                screeningStatus,
                screeningReasons,
                screeningWarnings,
                screeningAnswers
            } = req.body;
            const cleanRespondentAddress =
                String(respondentAddress || "").trim();

            const cleanRespondentEmail =
                String(respondentEmail || "").trim().toLowerCase();

            // Validate optional respondent email.
            if (
                cleanRespondentEmail &&
                !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanRespondentEmail)
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Please provide a valid respondent email address."
                });
            }

            if (
                cleanRespondentAddress.length > 500 ||
                cleanRespondentEmail.length > 254
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Respondent contact information is too long."
                });
            }
            if (
                !complainantName ||
                !respondentName ||
                !disputeType ||
                !incidentDetails
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Please provide all required complaint information."
                });
            }

            const cleanComplainant = String(complainantName).trim();
            const cleanRespondent = String(respondentName).trim();
            const cleanDisputeType = String(disputeType).trim();
            const cleanIncidentDetails = String(incidentDetails).trim();

            if (
                !cleanComplainant ||
                !cleanRespondent ||
                !cleanDisputeType ||
                !cleanIncidentDetails
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Complaint fields cannot be empty."
                });
            }

            if (
                cleanComplainant.length > 150 ||
                cleanRespondent.length > 150 ||
                cleanDisputeType.length > 100 ||
                cleanIncidentDetails.length > 10000
            ) {
                return res.status(400).json({
                    success: false,
                    message: "One or more complaint fields are too long."
                });
            }

            const newCase = await withTransaction(async (client) => {

                const insertResult = await client.query(
                    `INSERT INTO cases (
                        resident_id,
                        complainant_name,
                        respondent_name,
                        respondent_address,
                        respondent_email,
                        dispute_type,
                        incident_details,
                        screening_status,
                        screening_reasons,
                        screening_warnings,
                        screening_answers
                    )
                    VALUES (
                        $1, $2, $3, $4, $5, $6,
                        $7, $8, $9, $10, $11
                    )
                    RETURNING id`,
                    [
                        req.session.user.id,
                        cleanComplainant,
                        cleanRespondent,
                        cleanRespondentAddress || null,
                        cleanRespondentEmail || null,
                        cleanDisputeType,
                        cleanIncidentDetails,
                        screeningStatus || null,
                        JSON.stringify(screeningReasons || []),
                        JSON.stringify(screeningWarnings || []),
                        JSON.stringify(screeningAnswers || {})
                    ]
                );

                const caseId = insertResult.rows[0].id;

                const caseNumber =
                    `LR-${String(caseId).padStart(5, "0")}`;

                await client.query(
                    `UPDATE cases
                     SET case_number = $1
                     WHERE id = $2`,
                    [caseNumber, caseId]
                );

                const caseResult = await client.query(
                    `SELECT *
                     FROM cases
                     WHERE id = $1`,
                    [caseId]
                );

                return caseResult.rows[0];
            });

            res.status(201).json({
                success: true,
                message: "Complaint submitted successfully.",
                case: formatCase(newCase)
            });

        } catch (error) {
            console.error("Create case error:", error);

            res.status(500).json({
                success: false,
                message: "Unable to save complaint."
            });
        }
    }
);


// ======================================
// GET CASE DETAILS
// ======================================

// Check whether the current user is allowed to view this case.

router.get(
    "/:id",
    requireAuth,
    async (req, res) => {

        try {
            const caseId = Number(req.params.id);

            if (!Number.isInteger(caseId) || caseId < 1) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid case ID."
                });
            }

            const user = req.session.user;

            const result = await pool.query(
                `SELECT cases.*
                 FROM cases
                 WHERE cases.id = $1
                 AND (
                     cases.resident_id = $2
                     OR $3 IN ('secretary', 'admin')
                     OR EXISTS (
                         SELECT 1
                         FROM case_assignments
                         WHERE case_assignments.case_id = cases.id
                         AND case_assignments.lupon_user_id = $4
                     )
                 )`,
                [caseId, user.id, user.role, user.id]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: "Case not found."
                });
            }

            res.json({
                success: true,
                case: formatCase(result.rows[0])
            });

        } catch (error) {
            console.error("Get case details error:", error);

            res.status(500).json({
                success: false,
                message: "Unable to retrieve case details."
            });
        }
    }
);


// ======================================
// UPDATE ADMINISTRATIVE STATUS
// ======================================

// Secretary updates the administrative review status.

router.patch(
    "/:id/status",
    requireAuth,
    requireRole("secretary"),
    async (req, res) => {

        try {
            const caseId = Number(req.params.id);
            const { status, secretaryNotes } = req.body;

            const allowedStatuses = [
                "Pending Review",
                "Under Review",
                "Awaiting Clarification",
                "Ready for Lupon Assessment"
            ];

            if (!Number.isInteger(caseId) || caseId < 1) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid case ID."
                });
            }

            if (!allowedStatuses.includes(status)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid administrative status."
                });
            }

            const updated = await withTransaction(async (client) => {

                const lookup = await client.query(
                    `SELECT *
                     FROM cases
                     WHERE id = $1
                     FOR UPDATE`,
                    [caseId]
                );

                if (lookup.rows.length === 0) {
                    return { notFound: true };
                }

                const existingCase = lookup.rows[0];

                const currentStage = existingCase.case_stage;

                // Secretary status management is only allowed
                // during the initial review phase.
                if (
                    currentStage !== "Secretary Review" &&
                    currentStage !== "For Lupon Assessment"
                ) {
                    return {
                        invalidStage: true,
                        currentStage
                    };
                }

                // Prevent reverting a case that has already been
                // accepted for Lupon assessment.
                if (
                    currentStage === "For Lupon Assessment" &&
                    status !== "Ready for Lupon Assessment"
                ) {
                    return {
                        invalidStage: true,
                        currentStage
                    };
                }

                // Automatically synchronize the procedural stage
                // when the secretary marks the case as ready.
                const newStage =
                    status === "Ready for Lupon Assessment"
                        ? "For Lupon Assessment"
                        : currentStage;

                const history = parseJSON(existingCase.case_history);

                history.push({
                    action: "Administrative status updated",
                    previousStatus: existingCase.status,
                    newStatus: status,
                    previousStage: currentStage,
                    newStage: newStage,
                    notes: secretaryNotes || "",
                    updatedBy: req.session.user.fullName,
                    updatedAt: new Date().toISOString()
                });

                // Record the procedural stage transition as well.
                if (currentStage !== newStage) {
                    history.push({
                        action: "Case workflow stage updated",
                        previousStage: currentStage,
                        newStage: newStage,
                        updatedBy: req.session.user.fullName,
                        updatedAt: new Date().toISOString(),
                        notes: "Case marked Ready for Lupon Assessment."
                    });
                }

                await client.query(
                    `UPDATE cases
                     SET status = $1,
                         case_stage = $2,
                         secretary_notes = $3,
                         case_history = $4,
                         updated_at = CURRENT_TIMESTAMP
                     WHERE id = $5`,
                    [
                        status,
                        newStage,
                        secretaryNotes || existingCase.secretary_notes || "",
                        JSON.stringify(history),
                        caseId
                    ]
                );

                return {
                    success: true
                };
            });

            if (updated.notFound) {
                return res.status(404).json({
                    success: false,
                    message: "Case not found."
                });
            }

            if (updated.invalidStage) {
                return res.status(400).json({
                    success: false,
                    message: `Administrative status cannot be changed at the current workflow stage: ${updated.currentStage}.`
                });
            }

            res.json({
                success: true,
                message: "Case status and workflow stage updated successfully."
            });

        } catch (error) {
            console.error("Update case status error:", error);

            res.status(500).json({
                success: false,
                message: "Unable to update case status."
            });
        }
    }
);


// ======================================
// UPDATE CASE WORKFLOW
// ======================================

router.patch(
    "/:id/workflow",
    requireAuth,
    requireRole("secretary"),
    async (req, res) => {

        try {
            const caseId = Number(req.params.id);

            const {
                caseStage,
                arbitrationApplicable,
                note
            } = req.body;

            const allowedStages = [
                "Secretary Review",
                "For Lupon Assessment",
                "Mediation",
                "Conciliation",
                "Arbitration",
                "Resolved",
                "Certificate to File Action",
                "Closed"
            ];

            const allowedTransitions = {
                "Secretary Review": [
                    "For Lupon Assessment"
                ],

                "For Lupon Assessment": [
                    "Mediation",
                    "Conciliation",
                    "Arbitration"
                ],

                "Mediation": [
                    "Conciliation",
                    "Resolved",
                    "Certificate to File Action"
                ],

                "Conciliation": [
                    "Arbitration",
                    "Resolved",
                    "Certificate to File Action"
                ],

                "Arbitration": [
                    "Resolved",
                    "Certificate to File Action"
                ],

                "Resolved": [
                    "Closed"
                ],

                "Certificate to File Action": [
                    "Closed"
                ],

                "Closed": []
            };

            if (!Number.isInteger(caseId) || caseId < 1) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid case ID."
                });
            }

            if (!allowedStages.includes(caseStage)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid workflow stage."
                });
            }

            if (typeof arbitrationApplicable !== "boolean") {
                return res.status(400).json({
                    success: false,
                    message: "Please provide a valid arbitration setting."
                });
            }

            if (!note || !String(note).trim()) {
                return res.status(400).json({
                    success: false,
                    message: "Please provide workflow update notes."
                });
            }

            if (caseStage === "Arbitration" && !arbitrationApplicable) {
                return res.status(400).json({
                    success: false,
                    message: "Arbitration must be authorized before selecting this stage."
                });
            }

            const result = await withTransaction(async (client) => {

                const lookup = await client.query(
                    `SELECT *
                     FROM cases
                     WHERE id = $1
                     FOR UPDATE`,
                    [caseId]
                );

                if (lookup.rows.length === 0) {
                    return { notFound: true };
                }

                const existingCase = lookup.rows[0];

                if (existingCase.case_stage === "Closed") {
                    return {
                        error: "This case is already closed. No further workflow updates are allowed."
                    };
                }

                const previousStage =
                    existingCase.case_stage || "Secretary Review";

                if (
                    caseStage !== previousStage &&
                    ["Resolved", "Closed"].includes(caseStage)
                ) {
                    return {
                        error: "Use the dedicated resolution or closure form to complete this stage."
                    };
                }

                if (
                    caseStage !== previousStage &&
                    !allowedTransitions[previousStage]?.includes(caseStage)
                ) {
                    return {
                        error: `Cannot move a case from ${previousStage} to ${caseStage}.`
                    };
                }

                const history = parseJSON(existingCase.case_history);
                const recordedAt = new Date().toISOString();

                const newAdministrativeStatus =
                    getStatusForStage(caseStage) || existingCase.status;

                history.push({
                    action: "Workflow stage updated",
                    previousStage,
                    stage: caseStage,
                    note: String(note).trim(),
                    date: recordedAt,
                    updatedBy: req.session.user.fullName
                });

                if (existingCase.status !== newAdministrativeStatus) {
                    history.push({
                        action: "Administrative status synchronized",
                        previousStatus: existingCase.status,
                        newStatus: newAdministrativeStatus,
                        updatedAt: recordedAt,
                        updatedBy: req.session.user.fullName
                    });
                }

                await client.query(
                    `UPDATE cases
                    SET case_stage = $1,
                        arbitration_applicable = $2,
                        case_history = $3,
                        status = $4,
                        updated_at = NOW()
                    WHERE id = $5`,
                    [
                        caseStage,
                        arbitrationApplicable,
                        JSON.stringify(history),
                        newAdministrativeStatus,
                        caseId
                    ]
                );

                return {
                    caseStage,
                    status: newAdministrativeStatus,
                    arbitrationApplicable,
                    history
                };
            });

            if (result.notFound) {
                return res.status(404).json({
                    success: false,
                    message: "Case not found."
                });
            }

            if (result.error) {
                return res.status(400).json({
                    success: false,
                    message: result.error
                });
            }

            res.json({
                success: true,
                message: "Workflow updated successfully.",
                caseStage: result.caseStage,
                status: result.status,
                arbitrationApplicable: result.arbitrationApplicable,
                history: result.history
            });

        } catch (error) {
            console.error("Workflow update error:", error);

            res.status(500).json({
                success: false,
                message: "Unable to save workflow update."
            });
        }
    }
);


// ======================================
// RECORD CASE RESOLUTION
// ======================================

router.patch(
    "/:id/resolution",
    requireAuth,
    requireRole("secretary"),
    async (req, res) => {

        try {
            const caseId = Number(req.params.id);

            const { resolutionOutcome, resolutionNotes } = req.body;

            if (!Number.isInteger(caseId) || caseId < 1) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid case ID."
                });
            }

            const cleanOutcome = String(resolutionOutcome || "").trim();
            const cleanNotes = String(resolutionNotes || "").trim();

            if (!cleanOutcome || !cleanNotes) {
                return res.status(400).json({
                    success: false,
                    message: "Resolution outcome and notes are required."
                });
            }

            if (cleanOutcome.length > 100 || cleanNotes.length > 10000) {
                return res.status(400).json({
                    success: false,
                    message: "Resolution information is too long."
                });
            }

            const result = await withTransaction(async (client) => {

                const lookup = await client.query(
                    `SELECT *
                     FROM cases
                     WHERE id = $1
                     FOR UPDATE`,
                    [caseId]
                );

                if (lookup.rows.length === 0) {
                    return { notFound: true };
                }

                const existingCase = lookup.rows[0];

                const currentStage =
                    existingCase.case_stage || "Secretary Review";

                const eligibleStages = [
                    "Mediation",
                    "Conciliation",
                    "Arbitration"
                ];

                if (!eligibleStages.includes(currentStage)) {
                    return {
                        error: "This case is not currently eligible for resolution recording."
                    };
                }

                if (
                    existingCase.resolution_outcome ||
                    existingCase.resolved_at
                ) {
                    return {
                        error: "A resolution has already been recorded for this case."
                    };
                }

                const history = parseJSON(existingCase.case_history);
                const recordedAt = new Date().toISOString();

                history.push({
                    action: "Case resolution recorded",
                    previousStage: currentStage,
                    stage: "Resolved",
                    resolutionOutcome: cleanOutcome,
                    notes: cleanNotes,
                    recordedBy: req.session.user.fullName,
                    recordedAt
                });

                if (existingCase.status !== "Resolved") {
                    history.push({
                        action: "Administrative status synchronized",
                        previousStatus: existingCase.status,
                        newStatus: "Resolved",
                        updatedAt: recordedAt,
                        updatedBy: req.session.user.fullName
                    });
                }

                await client.query(
                    `UPDATE cases
                    SET case_stage = 'Resolved',
                        status = 'Resolved',
                        resolution_outcome = $1,
                        resolution_notes = $2,
                        resolved_at = CURRENT_TIMESTAMP,
                        resolved_by = $3,
                        case_history = $4,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $5`,
                    [
                        cleanOutcome,
                        cleanNotes,
                        req.session.user.id,
                        JSON.stringify(history),
                        caseId
                    ]
                );
                return { success: true };
            });

            if (result.notFound) {
                return res.status(404).json({
                    success: false,
                    message: "Case not found."
                });
            }

            if (result.error) {
                return res.status(400).json({
                    success: false,
                    message: result.error
                });
            }

            res.json({
                success: true,
                message: "Case resolution recorded successfully.",
                caseStage: "Resolved"
            });

        } catch (error) {
            console.error("Resolution update error:", error);

            res.status(500).json({
                success: false,
                message: "Unable to record case resolution."
            });
        }
    }
);


// ======================================
// CLOSE CASE
// ======================================

router.patch(
    "/:id/closure",
    requireAuth,
    requireRole("secretary"),
    async (req, res) => {

        try {
            const caseId = Number(req.params.id);
            const { closureNotes } = req.body;

            if (!Number.isInteger(caseId) || caseId < 1) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid case ID."
                });
            }

            const cleanNotes = String(closureNotes || "").trim();

            if (!cleanNotes) {
                return res.status(400).json({
                    success: false,
                    message: "Closure notes are required."
                });
            }

            if (cleanNotes.length > 10000) {
                return res.status(400).json({
                    success: false,
                    message: "Closure notes are too long."
                });
            }

            const result = await withTransaction(async (client) => {

                const lookup = await client.query(
                    `SELECT *
                     FROM cases
                     WHERE id = $1
                     FOR UPDATE`,
                    [caseId]
                );

                if (lookup.rows.length === 0) {
                    return { notFound: true };
                }

                const existingCase = lookup.rows[0];

                const currentStage =
                    existingCase.case_stage || "Secretary Review";

                const eligibleStages = [
                    "Resolved",
                    "Certificate to File Action"
                ];

                if (!eligibleStages.includes(currentStage)) {
                    return {
                        error: "Only resolved or certificate-to-file-action cases can be closed."
                    };
                }

                if (existingCase.closed_at) {
                    return {
                        error: "This case has already been closed."
                    };
                }

                const history = parseJSON(existingCase.case_history);
                const recordedAt = new Date().toISOString();

                history.push({
                    action: "Case closed",
                    previousStage: currentStage,
                    stage: "Closed",
                    notes: cleanNotes,
                    closedBy: req.session.user.fullName,
                    closedAt: recordedAt
                });

                if (existingCase.status !== "Closed") {
                    history.push({
                        action: "Administrative status synchronized",
                        previousStatus: existingCase.status,
                        newStatus: "Closed",
                        updatedAt: recordedAt,
                        updatedBy: req.session.user.fullName
                    });
                }

                await client.query(
                    `UPDATE cases
                    SET case_stage = 'Closed',
                        status = 'Closed',
                        closure_notes = $1,
                        closed_at = CURRENT_TIMESTAMP,
                        closed_by = $2,
                        case_history = $3,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $4`,
                    [
                        cleanNotes,
                        req.session.user.id,
                        JSON.stringify(history),
                        caseId
                    ]
                );

                return { success: true };
            });

            if (result.notFound) {
                return res.status(404).json({
                    success: false,
                    message: "Case not found."
                });
            }

            if (result.error) {
                return res.status(400).json({
                    success: false,
                    message: result.error
                });
            }

            res.json({
                success: true,
                message: "Case closed successfully.",
                caseStage: "Closed"
            });

        } catch (error) {
            console.error("Case closure error:", error);

            res.status(500).json({
                success: false,
                message: "Unable to close case."
            });
        }
    }
);


// ======================================
// ASSIGN CASE TO LUPON MEMBER
// ======================================

router.post(
    "/:id/assign",
    requireAuth,
    requireRole("secretary"),
    async (req, res) => {

        try {
            const caseId = Number(req.params.id);
            const luponUserId = Number(req.body.luponUserId);

            if (
                !Number.isInteger(caseId) ||
                caseId < 1 ||
                !Number.isInteger(luponUserId) ||
                luponUserId < 1
            ) {
                return res.status(400).json({
                    success: false,
                    message: "A valid case ID and Lupon member ID are required."
                });
            }

            const result = await withTransaction(async (client) => {

                const caseResult = await client.query(
                    `SELECT id
                     FROM cases
                     WHERE id = $1`,
                    [caseId]
                );

                if (caseResult.rows.length === 0) {
                    return { caseNotFound: true };
                }

                const userResult = await client.query(
                    `SELECT id, full_name, role
                     FROM users
                     WHERE id = $1`,
                    [luponUserId]
                );

                const luponUser = userResult.rows[0];

                if (!luponUser || luponUser.role !== "lupon") {
                    return { invalidUser: true };
                }

                const assignment = await client.query(
                    `INSERT INTO case_assignments (
                        case_id,
                        lupon_user_id
                    )
                    VALUES ($1, $2)
                    ON CONFLICT (case_id, lupon_user_id)
                    DO NOTHING
                    RETURNING id`,
                    [caseId, luponUserId]
                );

                const assignmentInserted = assignment.rowCount > 0;

                const historyResult = await client.query(
                    `SELECT case_history
                     FROM cases
                     WHERE id = $1
                     FOR UPDATE`,
                    [caseId]
                );

                const history = parseJSON(
                    historyResult.rows[0].case_history
                );

                if (assignmentInserted) {
                    history.push({
                        action: "Case assigned to Lupon member",
                        luponUserId: luponUser.id,
                        luponName: luponUser.full_name,
                        assignedBy: req.session.user.fullName,
                        assignedAt: new Date().toISOString()
                    });

                    await client.query(
                        `UPDATE cases
                         SET case_history = $1,
                             updated_at = CURRENT_TIMESTAMP
                         WHERE id = $2`,
                        [JSON.stringify(history), caseId]
                    );
                }

                return {
                    assignedTo: luponUser.full_name
                };
            });

            if (result.caseNotFound) {
                return res.status(404).json({
                    success: false,
                    message: "Case not found."
                });
            }

            if (result.invalidUser) {
                return res.status(400).json({
                    success: false,
                    message: "The selected account is not a Lupon member."
                });
            }

            res.json({
                success: true,
                message: "Case assignment processed.",
                assignedTo: result.assignedTo
            });

        } catch (error) {
            console.error("Assignment database error:", error);

            res.status(500).json({
                success: false,
                message: "Unable to assign case."
            });
        }
    }
);


// ======================================
// RECORD CASE PROCEEDINGS
// ======================================

// Assigned Lupon member records a proceeding.

router.post(
    "/:id/proceedings",
    requireAuth,
    requireRole("lupon"),
    async (req, res) => {

        try {
            const caseId = Number(req.params.id);

            const {
                proceedingType,
                meetingDate,
                attendees,
                outcome,
                summary,
                nextAction
            } = req.body;

            const allowedTypes = [
                "Mediation",
                "Conciliation",
                "Arbitration"
            ];

            if (!Number.isInteger(caseId) || caseId < 1) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid case ID."
                });
            }

            if (
                !allowedTypes.includes(proceedingType) ||
                !meetingDate ||
                !outcome ||
                !summary
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Please provide a valid proceeding type, meeting date, outcome, and summary."
                });
            }

            const result = await withTransaction(async (client) => {

                const lookup = await client.query(
                    `SELECT cases.*
                     FROM cases
                     INNER JOIN case_assignments
                        ON cases.id = case_assignments.case_id
                     WHERE cases.id = $1
                       AND case_assignments.lupon_user_id = $2
                     FOR UPDATE OF cases`,
                    [caseId, req.session.user.id]
                );

                if (lookup.rows.length === 0) {
                    return { notAssigned: true };
                }

                const existingCase = lookup.rows[0];

                const currentStage =
                    existingCase.case_stage || "Secretary Review";

                // Prevent proceedings before the case is ready.
                const permittedProceedings = {
                    "For Lupon Assessment": [
                        "Mediation",
                        "Conciliation",
                        "Arbitration"
                    ],

                    "Mediation": [
                        "Mediation",
                        "Conciliation"
                    ],

                    "Conciliation": [
                        "Conciliation",
                        "Arbitration"
                    ],

                    "Arbitration": [
                        "Arbitration"
                    ]
                };

                if (
                    !permittedProceedings[currentStage] ||
                    !permittedProceedings[currentStage].includes(proceedingType)
                ) {
                    return {
                        invalidTransition: true,
                        currentStage,
                        proceedingType
                    };
                }

                if (
                    proceedingType === "Arbitration" &&
                    !existingCase.arbitration_applicable
                ) {
                    return {
                        forbidden: true
                    };
                }

                const proceedings = parseJSON(
                    existingCase.case_proceedings
                );

                const history = parseJSON(
                    existingCase.case_history
                );

                const recordedAt = new Date().toISOString();

                const newProceeding = {
                    proceedingType,
                    meetingDate,
                    attendees: Array.isArray(attendees) ? attendees : [],
                    outcome,
                    summary,
                    nextAction: nextAction || "",
                    recordedBy: req.session.user.fullName,
                    recordedAt
                };

                proceedings.push(newProceeding);

                history.push({
                    action: `${proceedingType} proceeding recorded`,
                    proceedingType,
                    recordedBy: req.session.user.fullName,
                    recordedAt
                });

                const nextStage = proceedingType;

                const newAdministrativeStatus =
                    getAdministrativeStatusFromStage(nextStage);

                if (existingCase.case_stage !== nextStage) {
                    history.push({
                        action: "Workflow stage updated",
                        previousStage: currentStage,
                        newStage: nextStage,
                        updatedAt: recordedAt,
                        updatedBy: req.session.user.fullName
                    });
                }

                if (existingCase.status !== newAdministrativeStatus) {
                    history.push({
                        action: "Administrative status synchronized",
                        previousStatus: existingCase.status,
                        newStatus: newAdministrativeStatus,
                        updatedAt: recordedAt,
                        updatedBy: req.session.user.fullName
                    });
                }

                await client.query(
                    `UPDATE cases
                    SET case_stage = $1,
                        status = $2,
                        case_proceedings = $3,
                        case_history = $4,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $5`,
                    [
                        nextStage,
                        newAdministrativeStatus,
                        JSON.stringify(proceedings),
                        JSON.stringify(history),
                        caseId
                    ]
                );

                return {
                    proceeding: newProceeding,
                    caseStage: nextStage,
                    status: newAdministrativeStatus
                };
            });

            if (result.notAssigned) {
                return res.status(403).json({
                    success: false,
                    message: "You are not assigned to this case."
                });
            }

            if (result.invalidTransition) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot record ${result.proceedingType} proceedings while the case is at ${result.currentStage}.`
                });
            }

            if (result.forbidden) {
                return res.status(403).json({
                    success: false,
                    message: "Arbitration has not been authorized for this case."
                });
            }

            res.status(201).json({
                success: true,
                message: "Proceeding recorded successfully.",
                proceeding: result.proceeding,
                caseStage: result.caseStage,
                status: result.status
            });

        } catch (error) {
            console.error("Save proceeding error:", error);

            res.status(500).json({
                success: false,
                message: "Unable to save proceeding."
            });
        }
    }
);

// ======================================
// GET CASE EVIDENCE
// Authorized staff only
// ======================================

router.get("/:id/evidence", requireAuth, async (req, res) => {
    try {
        const caseId = Number(req.params.id);

        if (!Number.isInteger(caseId) || caseId <= 0) {
            return res.status(400).json({
                success: false,
                message: "Invalid case ID."
            });
        }

        const userId = req.session.user.id;
        const userRole = req.session.user.role;

        // Confirm that the case exists.
        const caseResult = await pool.query(
            `SELECT id FROM cases WHERE id = $1`,
            [caseId]
        );

        if (caseResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Case not found."
            });
        }

        // Secretaries and admins can access all case evidence.
        let authorized =
            userRole === "secretary" ||
            userRole === "admin";

        // Lupon members can access evidence only for assigned cases.
        if (userRole === "lupon") {
            const assignmentResult = await pool.query(
                `
                    SELECT id
                    FROM case_assignments
                    WHERE case_id = $1
                    AND lupon_user_id = $2
                `,
                [caseId, userId]
            );

            authorized = assignmentResult.rows.length > 0;
        }

        if (!authorized) {
            return res.status(403).json({
                success: false,
                message: "You are not authorized to access this evidence."
            });
        }

        // Retrieve evidence metadata.
        const evidenceResult = await pool.query(
            `
                SELECT
                    id,
                    original_filename,
                    storage_key,
                    mime_type,
                    file_size,
                    created_at
                FROM case_evidence
                WHERE case_id = $1
                ORDER BY created_at ASC
            `,
            [caseId]
        );

        // Generate temporary signed URLs.
        const evidence = [];

        for (const file of evidenceResult.rows) {
            const { data, error } = await supabase.storage
                .from(supabaseBucket)
                .createSignedUrl(file.storage_key, 60);

            if (error) {
                throw error;
            }

            evidence.push({
                id: file.id,
                filename: file.original_filename,
                mimeType: file.mime_type,
                fileSize: Number(file.file_size),
                uploadedAt: file.created_at,
                url: data.signedUrl
            });
        }

        return res.json({
            success: true,
            evidence
        });

    } catch (error) {
        console.error("Retrieve case evidence error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to retrieve case evidence."
        });
    }
});

module.exports = router;
