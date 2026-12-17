ALTER TABLE nodes ADD COLUMN pending_generation_params TEXT;
--> statement-breakpoint
ALTER TABLE node_result_versions ADD COLUMN generation_params TEXT;
