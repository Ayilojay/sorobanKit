export interface paths {
    "/health": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Check platform health */
        get: operations["getHealth"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/federation": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Resolve a federation name or address */
        get: operations["getFederation"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/lookup": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Look up registered usernames */
        get: operations["lookupUsernames"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/tags": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List tags */
        get: operations["listTags"];
        put?: never;
        /**
         * Create a tag
         * @description Registers a new tag (username). If the name was soft-deleted and its reservation window has not expired, registration is rejected with `409 Conflict`. Once the window expires the name is reusable.
         */
        post: operations["createTag"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/tags/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Tag identifier */
                id: components["parameters"]["TagIdParam"];
            };
            cookie?: never;
        };
        /** Get a tag by id */
        get: operations["getTag"];
        put?: never;
        post?: never;
        /**
         * Soft-delete a tag
         * @description Soft-deletes the tag and starts the reservation window (`SOFT_DELETE_RESERVATION_DAYS`, default 30 days) during which the name cannot be reused. The transition is transactional; concurrent deletes/restores/registrations cannot create multiple owners.
         */
        delete: operations["deleteTag"];
        options?: never;
        head?: never;
        /** Update a tag */
        patch: operations["updateTag"];
        trace?: never;
    };
    "/api/tags/{id}/restore": {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Tag identifier */
                id: components["parameters"]["TagIdParam"];
            };
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Restore a soft-deleted tag
         * @description Restores a soft-deleted tag within its reservation window. Requires the original owner's authenticated identity and the `deletedAt` value observed at deletion time as restoration proof. Fails with `409 Conflict` on stale/already-restored state and `410 Gone` after the reservation window expires.
         */
        post: operations["restoreTag"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/addresses/{address}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get tags for a Stellar address */
        get: operations["getAddressTags"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/activity": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List activity feed entries */
        get: operations["listActivity"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/stats": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get platform statistics
         * @description Returns aggregate statistics served from the refreshable reporting read model. The response includes the source watermark and refresh status so clients can reason about staleness. Reporting refreshes run asynchronously and never block payment writes.
         */
        get: operations["getStats"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/admin/stats": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get admin statistics */
        get: operations["getAdminStats"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/versions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List published API contract versions
         * @description Returns the versioned client contracts the server still supports, including deprecation windows. Clients and the backward-compatibility test suite use this to pin the contract they validate against.
         */
        get: operations["listApiVersions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/contracts/interface": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get the machine-readable contract interface artifact
         * @description Returns the machine-readable description of the Soroban contract interface (functions, arguments, return types, events and error codes) derived from the same source of truth as the deployed contract. The artifact is versioned and carries a content digest so clients can pin and verify the interface they integrate against. Optional `version` selects a previously published artifact; when omitted the current interface is returned.
         */
        get: operations["getContractInterface"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/admin/stats/refresh": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get reporting read model refresh status
         * @description Returns the current refresh status and source watermark of the reporting read model.
         */
        get: operations["getStatsRefreshStatus"];
        put?: never;
        /**
         * Trigger a reporting read model refresh
         * @description Enqueues an asynchronous refresh of the reporting read model. The refresh runs decoupled from the payment write path and records the source watermark on completion. Returns the current refresh status.
         */
        post: operations["refreshStats"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/admin/api-keys": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List API keys */
        get: operations["listApiKeys"];
        put?: never;
        /**
         * Issue an API key
         * @description Issues a new API key. The raw key material is returned exactly once in the response and is never retrievable afterwards; only a redacted fingerprint is exposed by subsequent reads.
         */
        post: operations["createApiKey"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/admin/api-keys/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description API key identifier */
                id: components["parameters"]["ApiKeyIdParam"];
            };
            cookie?: never;
        };
        /** Get an API key (redacted) */
        get: operations["getApiKey"];
        put?: never;
        post?: never;
        /**
         * Revoke an API key
         * @description Immediately revokes the API key. Revocation takes effect synchronously and is recorded in the audit log with the acting principal and reason.
         */
        delete: operations["revokeApiKey"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/admin/api-keys/{id}/rotate": {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description API key identifier */
                id: components["parameters"]["ApiKeyIdParam"];
            };
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Rotate an API key
         * @description Issues a successor key and links it to the predecessor. The predecessor remains valid for the bounded overlap window (`overlapSeconds`) and is revoked automatically when the window elapses. The raw successor key material is returned exactly once. Rotation is idempotent per `Idempotency-Key` and audited.
         */
        post: operations["rotateApiKey"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/admin/step-up": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Request a step-up verification challenge
         * @description Creates a short-lived, single-use step-up challenge bound to the requested action and the SHA-256 hash of the request payload. The challenge must be confirmed before the protected action is executed.
         */
        post: operations["requestStepUpChallenge"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/admin/step-up/{challengeId}/confirm": {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Step-up challenge identifier */
                challengeId: components["parameters"]["StepUpChallengeIdParam"];
            };
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Confirm a step-up verification challenge
         * @description Confirms the challenge with the second factor. On success the challenge is consumed (single use) and the returned token authorizes exactly one execution of the bound action and payload hash until it expires.
         */
        post: operations["confirmStepUpChallenge"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/admin/contracts/{contractId}/upgrade": {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Contract identifier */
                contractId: components["parameters"]["ContractIdParam"];
            };
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Upgrade a contract
         * @description High-impact action requiring a valid step-up token bound to this action and the payload hash. The upgrade is audited with the step-up evidence.
         */
        post: operations["upgradeContract"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/admin/treasury": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Change treasury configuration
         * @description High-impact action requiring a valid step-up token bound to this action and the payload hash. The change is audited with the step-up evidence.
         */
        post: operations["updateTreasury"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/admin/exports": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Start a bulk export
         * @description High-impact action requiring a valid step-up token bound to this action and the payload hash. The export request is audited with the step-up evidence.
         */
        post: operations["createBulkExport"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        TagInput: {
            username: string;
            address: string;
        };
        Tag: {
            id: string;
            username: string;
            address: string;
            /** Format: date-time */
            createdAt?: string;
            /** Format: date-time */
            deletedAt?: string;
        };
        TagList: {
            data: components["schemas"]["Tag"][];
            totalCount?: number;
            totalPages?: number;
            currentPage?: number;
        };
        ActivityList: {
            data: {
                [key: string]: unknown;
            }[];
            nextCursor?: string;
            hasMore?: boolean;
        };
        /** @description Aggregate metrics and the refresh watermark for the reporting read model. */
        Stats: {
            [key: string]: unknown;
        };
        StatsRefreshStatus: {
            /** @enum {string} */
            status: "idle" | "refreshing" | "succeeded" | "failed";
            /** Format: date-time */
            sourceWatermark?: string;
            /** Format: date-time */
            startedAt?: string;
            /** Format: date-time */
            completedAt?: string;
            error?: string;
        };
        Error: {
            /** @constant */
            success: false;
            error: {
                /** @enum {string} */
                code: "INVALID_INPUT" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "METHOD_NOT_ALLOWED" | "GONE" | "CONFLICT" | "PAYLOAD_TOO_LARGE" | "UNSUPPORTED_MEDIA_TYPE" | "VALIDATION_FAILED" | "RATE_LIMITED" | "INTERNAL_ERROR" | "UPSTREAM_ERROR" | "SERVICE_UNAVAILABLE";
                message: string;
                retryable: boolean;
                details?: {
                    field: string;
                    message: string;
                }[];
            };
            correlation_id?: string;
            reference_id?: string;
        };
        HealthStatus: {
            /** @enum {string} */
            status: "UP";
            /** Format: date-time */
            timestamp: string;
            /** @enum {string} */
            database: "up";
            /** @enum {string} */
            redis: "up" | "not configured";
            /** @enum {string} */
            horizon: "up";
        };
        FederationEntry: {
            stellar_address: string;
            account_id: string;
            memo_type?: string;
            memo?: string;
        };
        LookupResult: {
            username?: string;
            address?: string;
            primary?: string;
            usernames?: string[];
            data?: {
                [key: string]: unknown;
            }[];
            totalCount?: number;
            totalPages?: number;
            currentPage?: number;
        };
        RestoreTagInput: {
            /**
             * Format: date-time
             * @description The `deletedAt` value observed at deletion time; used as restoration proof. A mismatch is rejected with 409 Conflict.
             */
            deletedAt: string;
        };
        /** @description Versioned client contract metadata used by the backward-compatibility test suite. */
        ApiVersion: {
            /** @description Semantic version of the published API contract. */
            version: string;
            /** @description Whether the version is still supported for existing clients. */
            status: "active" | "deprecated" | "sunset";
            /** Format: date-time */
            releasedAt: string;
            /** Format: date-time */
            deprecatedAt?: string;
            /** Format: date-time */
            sunsetAt?: string;
            /** @description Human-readable migration guidance for clients on this version. */
            deprecationNotice?: string;
        };
        ApiVersionList: {
            data: components["schemas"]["ApiVersion"][];
        };
        /** @description Machine-readable description of the Soroban contract interface. */
        ContractInterface: {
            /** @description Semantic version of the contract interface artifact. */
            version: string;
            /** @description Identifier of the contract the artifact describes. */
            contractId: string;
            /** @description Digest of the canonical artifact payload, used by clients to verify the interface they integrate against. */
            digest: string;
            /** Format: date-time */
            generatedAt: string;
            /** @description Callable contract functions with their arguments and return types. */
            functions: components["schemas"]["ContractFunction"][];
            /** @description Events emitted by the contract. */
            events: components["schemas"]["ContractEvent"][];
            /** @description Error codes the contract can return. */
            errors: components["schemas"]["ContractError"][];
        };
        ContractFunction: {
            name: string;
            /** @description Whether the function mutates contract state. */
            mutating: boolean;
            /** @description Whether the function requires authorization. */
            requiresAuth: boolean;
            inputs: components["schemas"]["ContractTypeRef"][];
            outputs: components["schemas"]["ContractTypeRef"][];
        };
        ContractEvent: {
            name: string;
            topics: components["schemas"]["ContractTypeRef"][];
            data: components["schemas"]["ContractTypeRef"][];
        };
        ContractError: {
            code: number;
            name: string;
            message?: string;
        };
        ContractTypeRef: {
            name: string;
            /** @enum {string} */
            kind: "primitive" | "struct" | "enum" | "vec" | "map" | "option" | "bytes" | "address" | "u32" | "i32" | "u64" | "i64" | "u128" | "i128" | "bool" | "symbol" | "string" | "void";
            /** @description Nested type references for composite types (e.g. vec element, map key/value, option inner). */
            typeArgs?: components["schemas"]["ContractTypeRef"][];
            /** @description Field definitions for struct types. */
            fields?: {
                name: string;
                type: components["schemas"]["ContractTypeRef"];
            }[];
            /** @description Variant definitions for enum types. */
            variants?: {
                name: string;
                value?: number;
            }[];
        };
    };
    responses: {
        /** @description A standardized API error */
        ApiErrorResponse: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["Error"];
            };
        };
        /** @description Invalid request */
        BadRequest: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["Error"];
            };
        };
        /** @description Authentication required or invalid credentials */
        Unauthorized: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["Error"];
            };
        };
        /** @description Authenticated but not permitted (e.g. not the original owner) */
        Forbidden: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["Error"];
            };
        };
        /** @description Resource not found */
        NotFound: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["Error"];
            };
        };
        /** @description State transition conflict (name reserved, stale restore proof, or concurrent transition lost) */
        Conflict: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["Error"];
            };
        };
        /** @description Reservation window expired; the tag can no longer be restored */
        Gone: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/json": components["schemas"]["Error"];
            };
        };
    };
    parameters: {
        /** @description Page number (1-based) */
        PageParam: number;
        /** @description Maximum number of items per page */
        LimitParam: number;
        /** @description Opaque cursor for pagination */
        CursorParam: string;
        /** @description Tag identifier */
        TagIdParam: string;
        /** @description Stellar account address */
        AddressParam: string;
        /** @description Token identifier (asset code or contract address) */
        TokenParam: string;
        /** @description Published client contract version to validate against (e.g. `2024-01-01`). */
        ApiVersionParam: string;
    };
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    getHealth: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description All configured dependencies are healthy */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["HealthStatus"];
                };
            };
            503: components["responses"]["ApiErrorResponse"];
        };
    };
    getFederation: {
        parameters: {
            query: {
                q: string;
                type?: "id" | "name";
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Resolved federation identity */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["FederationEntry"];
                };
            };
            400: components["responses"]["ApiErrorResponse"];
            404: components["responses"]["ApiErrorResponse"];
            500: components["responses"]["ApiErrorResponse"];
            502: components["responses"]["ApiErrorResponse"];
            503: components["responses"]["ApiErrorResponse"];
        };
    };
    lookupUsernames: {
        parameters: {
            query?: {
                address?: string;
                search?: string;
                all?: boolean;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Lookup result */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LookupResult"];
                };
            };
            400: components["responses"]["ApiErrorResponse"];
            404: components["responses"]["ApiErrorResponse"];
            500: components["responses"]["ApiErrorResponse"];
            503: components["responses"]["ApiErrorResponse"];
        };
    };
    listTags: {
        parameters: {
            query?: {
                /** @description Page number (1-based) */
                page?: components["parameters"]["PageParam"];
                /** @description Maximum number of items per page */
                limit?: components["parameters"]["LimitParam"];
                /** @description Search query */
                q?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description A paginated list of tags */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TagList"];
                };
            };
            400: components["responses"]["BadRequest"];
        };
    };
    createTag: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TagInput"];
            };
        };
        responses: {
            /** @description Tag created */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Tag"];
                };
            };
            400: components["responses"]["BadRequest"];
            401: components["responses"]["Unauthorized"];
            409: components["responses"]["Conflict"];
        };
    };
    getTag: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Tag identifier */
                id: components["parameters"]["TagIdParam"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Tag details */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Tag"];
                };
            };
            404: components["responses"]["NotFound"];
        };
    };
    deleteTag: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Tag identifier */
                id: components["parameters"]["TagIdParam"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Tag soft-deleted */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            401: components["responses"]["Unauthorized"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["Conflict"];
        };
    };
    updateTag: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Tag identifier */
                id: components["parameters"]["TagIdParam"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TagInput"];
            };
        };
        responses: {
            /** @description Updated tag */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Tag"];
                };
            };
            400: components["responses"]["BadRequest"];
            401: components["responses"]["Unauthorized"];
            404: components["responses"]["NotFound"];
        };
    };
    restoreTag: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Tag identifier */
                id: components["parameters"]["TagIdParam"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RestoreTagInput"];
            };
        };
        responses: {
            /** @description Tag restored */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Tag"];
                };
            };
            400: components["responses"]["BadRequest"];
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["Conflict"];
            410: components["responses"]["Gone"];
        };
    };
    getAddressTags: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Stellar account address */
                address: components["parameters"]["AddressParam"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Tags associated with the address */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TagList"];
                };
            };
            400: components["responses"]["BadRequest"];
            404: components["responses"]["NotFound"];
        };
    };
    listActivity: {
        parameters: {
            query?: {
                /** @description Opaque cursor for pagination */
                cursor?: components["parameters"]["CursorParam"];
                /** @description Maximum number of items per page */
                limit?: components["parameters"]["LimitParam"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Cursor-paginated activity feed */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ActivityList"];
                };
            };
            400: components["responses"]["BadRequest"];
        };
    };
    getStats: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Aggregate platform statistics from the reporting read model */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Stats"];
                };
            };
        };
    };
    getAdminStats: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Administrative statistics */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Stats"];
                };
            };
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
        };
    };
    listApiVersions: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Published API contract versions and their deprecation windows */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiVersionList"];
                };
            };
        };
    };
    getContractInterface: {
        parameters: {
            query?: {
                /** @description Published contract interface version to return (defaults to the current interface). */
                version?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Machine-readable contract interface artifact */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContractInterface"];
                };
            };
            400: components["responses"]["BadRequest"];
            404: components["responses"]["NotFound"];
            503: components["responses"]["ApiErrorResponse"];
        };
    };
    getStatsRefreshStatus: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Current refresh status */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StatsRefreshStatus"];
                };
            };
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
        };
    };
    refreshStats: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Refresh accepted and running asynchronously */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StatsRefreshStatus"];
                };
            };
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
            /** @description A refresh is already in progress */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StatsRefreshStatus"];
                };
            };
        };
    };
    listApiKeys: {
        parameters: {
            query?: {
                /** @description Page number (1-based) */
                page?: components["parameters"]["PageParam"];
                /** @description Maximum number of items per page */
                limit?: components["parameters"]["LimitParam"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description A paginated list of API keys (redacted) */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiKeyList"];
                };
            };
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
        };
    };
    createApiKey: {
        parameters: {
            query?: never;
            header?: {
                /** @description Idempotency key for safe retries */
                "Idempotency-Key"?: string;
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ApiKeyInput"];
            };
        };
        responses: {
            /** @description Key issued; raw material returned once */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiKeySecret"];
                };
            };
            400: components["responses"]["BadRequest"];
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
            409: components["responses"]["Conflict"];
        };
    };
    getApiKey: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description API key identifier */
                id: components["parameters"]["ApiKeyIdParam"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Redacted API key metadata */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiKey"];
                };
            };
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
            404: components["responses"]["NotFound"];
        };
    };
    revokeApiKey: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description API key identifier */
                id: components["parameters"]["ApiKeyIdParam"];
            };
            cookie?: never;
        };
        requestBody?: {
            content: {
                "application/json": components["schemas"]["RevokeApiKeyInput"];
            };
        };
        responses: {
            /** @description Key revoked immediately */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["BadRequest"];
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["Conflict"];
        };
    };
    rotateApiKey: {
        parameters: {
            query?: never;
            header?: {
                /** @description Idempotency key for safe retries */
                "Idempotency-Key"?: string;
            };
            path: {
                /** @description API key identifier */
                id: components["parameters"]["ApiKeyIdParam"];
            };
            cookie?: never;
        };
        requestBody?: {
            content: {
                "application/json": components["schemas"]["RotateApiKeyInput"];
            };
        };
        responses: {
            /** @description Successor key issued; raw material returned once */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiKeySecret"];
                };
            };
            400: components["responses"]["BadRequest"];
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["Conflict"];
        };
    };
    requestStepUpChallenge: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["StepUpChallengeInput"];
            };
        };
        responses: {
            /** @description Challenge created */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StepUpChallenge"];
                };
            };
            400: components["responses"]["BadRequest"];
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
        };
    };
    confirmStepUpChallenge: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Step-up challenge identifier */
                challengeId: components["parameters"]["StepUpChallengeIdParam"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["StepUpConfirmationInput"];
            };
        };
        responses: {
            /** @description Challenge confirmed; single-use token issued */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StepUpToken"];
                };
            };
            400: components["responses"]["BadRequest"];
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["Conflict"];
            410: components["responses"]["Gone"];
        };
    };
    upgradeContract: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Contract identifier */
                contractId: components["parameters"]["ContractIdParam"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ContractUpgradeInput"];
            };
        };
        responses: {
            /** @description Contract upgrade accepted */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["StatsRefreshStatus"];
                };
            };
            400: components["responses"]["BadRequest"];
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["Conflict"];
            410: components["responses"]["Gone"];
        };
    };
    updateTreasury: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TreasuryUpdateInput"];
            };
        };
        responses: {
            /** @description Treasury configuration updated */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Stats"];
                };
            };
            400: components["responses"]["BadRequest"];
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
            409: components["responses"]["Conflict"];
            410: components["responses"]["Gone"];
        };
    };
    createBulkExport: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["BulkExportInput"];
            };
        };
        responses: {
            /** @description Export queued */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["BulkExport"];
                };
            };
            400: components["responses"]["BadRequest"];
            401: components["responses"]["Unauthorized"];
            403: components["responses"]["Forbidden"];
            409: components["responses"]["Conflict"];
            410: components["responses"]["Gone"];
        };
    };
}
