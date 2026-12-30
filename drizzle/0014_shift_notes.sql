CREATE TABLE "shift_notes" (
	"id" text PRIMARY KEY NOT NULL,
	"staff_user_id" text NOT NULL,
	"session_id" text,
	"event" text NOT NULL,
	"cash_cents" integer,
	"comment" text,
	"created_at" bigint NOT NULL,
	CONSTRAINT "shift_notes_event" CHECK (event IN ('sign_in', 'sign_out')),
	CONSTRAINT "shift_notes_cash_nonneg" CHECK (cash_cents IS NULL OR cash_cents >= 0),
	CONSTRAINT "shift_notes_not_empty" CHECK (cash_cents IS NOT NULL OR comment IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "shift_notes" ADD CONSTRAINT "shift_notes_staff_user_id_staff_users_id_fk" FOREIGN KEY ("staff_user_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "shift_notes_created_idx" ON "shift_notes" USING btree ("created_at");