"""A3M Router adapter implementations."""

from .autogen import A3MAutoGenAdapter
from .config import A3MConfig
from .haystack import A3MHaystackAdapter
from .langchain import A3MLangChainAdapter
from .langgraph import A3MLangGraphAdapter
from .llamaindex import A3MLlamaIndexAdapter
from .pinecone import A3MPineconeAdapter
from .vercel import A3MVercelAdapter, createA3MProvider

__all__ = [
    "A3MLangChainAdapter",
    "A3MLlamaIndexAdapter",
    "A3MAutoGenAdapter",
    "A3MVercelAdapter",
    "createA3MProvider",
    "A3MHaystackAdapter",
    "A3MPineconeAdapter",
    "A3MLangGraphAdapter",
    "A3MConfig",
]
