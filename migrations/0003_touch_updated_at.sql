CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER memory_records_set_updated_at
BEFORE UPDATE ON memory_records
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
