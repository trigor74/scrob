"""reconcile two alembic heads left after the sync-v2.41.0 merge

Revision ID: e25c5c24dd9a
Revises: 33ce929084e8, spoilers
Create Date: 2026-12-04 21:11:27.204772

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'e25c5c24dd9a'
down_revision: Union[str, Sequence[str], None] = ('33ce929084e8', 'spoilers')
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    pass


def downgrade() -> None:
    """Downgrade schema."""
    pass
