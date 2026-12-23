from functools import lru_cache

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="CURICULLA_",
        env_file=".env",
        extra="ignore",
    )

    database_url: str = (
        "postgresql+psycopg://curriculla:CHANGE_ME@127.0.0.1:5432/curriculla"
    )
    admin_reset_token: SecretStr | None = Field(default=None, min_length=8, max_length=256)
    cors_origins: str = "http://localhost:8443"
    expiry_warning_days: int = Field(default=7, ge=0, le=365)

    @property
    def cors_origin_list(self) -> list[str]:
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()
