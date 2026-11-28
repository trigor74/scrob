"""reconcile two alembic heads left after the sync-v2.40.0 merge

Revision ID: 33ce929084e8
Revises: wlar0002, ratingsource
Create Date: 2026-11-28 21:33:28.616790

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '33ce929084e8'
down_revision: Union[str, Sequence[str], None] = ('wlar0002', 'ratingsource')
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    pass


def downgrade() -> None:
    """Downgrade schema."""
    pass
