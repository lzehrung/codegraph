from dataclasses import dataclass
from typing import ClassVar, Final, Optional, Annotated, TypeVar
from unindexed import Foreign
import attr_models as model
from attr_models import Repo, Other, NoSave

T = TypeVar('T')
repo = Other()

@dataclass
class Service(Foreign):
    repo: Repo
    other: 'model.Other'
    maybe: Optional[Repo] = None
    final: Final[Repo] = Repo()
    nullable: Repo | None = None
    note: Annotated[Repo, 'metadata']
    shared: ClassVar[Repo] = Repo()
    container: list[Repo]
    class_value: type[Repo]
    union: Repo | Other
    typed_var: T
    unknown_base: NoSave

    def __init__(self, r: Repo, o):
        self.explicit: Repo = r
        self.made = Repo()
        self.param = r
        self.untyped = o

    def reset(self):
        self.made = None
        self.explicit = Other()  # Violates the annotation; navigation still follows the written type.

    def __getattr__(self, name): return None
    def __getattribute__(self, name): return super().__getattribute__(name)

    def run(self):
        self.repo.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy
        self.other.save()  # @goto attrDecoy @ref attrDecoy @not-ref attrSave
        self.explicit.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy
        self.made.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy
        self.param.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy
        self.untyped.save()  # @goto not_found=save @not-ref attrDecoy @not-ref attrSave
        if self.maybe: self.maybe.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy
        self.final.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy
        if self.nullable: self.nullable.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy
        self.note.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy
        self.container.save()  # @goto not_found=save @not-ref attrSave @not-ref attrDecoy
        self.class_value.save()  # @goto not_found=save @not-ref attrSave @not-ref attrDecoy
        self.union.save()  # @goto not_found=save @not-ref attrSave @not-ref attrDecoy
        self.typed_var.save()  # @goto not_found=save @not-ref attrSave @not-ref attrDecoy
        self.unknown_base.save()  # @goto not_found=save @not-ref attrSave @not-ref attrDecoy
        return self.repo.limit  # @goto attrLimit @ref attrLimit

    @classmethod
    def shared_save(cls): cls.shared.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy

    @staticmethod
    def static_save(self): self.repo.save()  # @goto not_found=save @not-ref attrSave @not-ref attrDecoy

    class Nested:
        repo: Other
        def run(self): self.repo.save()  # @goto attrDecoy @ref attrDecoy @not-ref attrSave

class Sub(Service):
    def run(self): self.repo.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy

class Override(Service):
    repo: Other
    def run(self): self.repo.save()  # @goto attrDecoy @ref attrDecoy @not-ref attrSave

class Container:
    service: Service
    def run(self): self.service.repo.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy

def use(s: Service): s.repo.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy

class Mixin:
    def run(self): self.repo.save()  # @goto not_found=save @not-ref attrSave @not-ref attrDecoy

class Untracked(Foreign):
    def run(self): self.repo.save()  # @goto not_found=save @not-ref attrSave @not-ref attrDecoy

class Inferred:
    def __init__(self): self.edge = Repo()
    def run(self): self.edge.save()  # @goto attrSave @ref attrSave @not-ref attrDecoy

class ParentWrite(Inferred):
    def mutate(self): self.edge = Other()
