package app

import model.Repo

fun ordinary(repo: Repo) = repo.size // @goto elementSize @ref elementSize
fun array(vararg /* arguments */ repos: Repo) = repos.size // @goto not_found=size @not-ref elementSize @rename elementSize unsafe
class Bag(vararg val repos: Repo) {
  fun count() = repos.size // @goto not_found=size @not-ref elementSize
}
